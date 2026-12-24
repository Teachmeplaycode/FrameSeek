import asyncio
import base64
import io
import json
import zipfile

import httpx
import pytest
from fastapi import FastAPI

from modules.study.recall.ai_import import AiImportService, create_ai_router
from modules.study.recall.docx_import import bind_docx_figures, extract_docx_figures, extract_docx_text


def png(color):
    image = pytest.importorskip("PIL.Image")
    result = io.BytesIO()
    image.new("RGB", (16, 9), color).save(result, "PNG")
    return result.getvalue()


def docx_bank():
    images = [png(color) for color in ("red", "green", "blue", "white")]

    def paragraph(text="", *image_ids):
        draws = "".join(f'<w:r><w:drawing><a:blip r:embed="rId{index}"/></w:drawing></w:r>' for index in image_ids)
        return f"<w:p><w:r><w:t>{text}</w:t></w:r>{draws}</w:p>"

    body = (
        paragraph("1. 根据两张示意图选择对应结构。", 1)
        + paragraph("", 2)
        + paragraph("答案：以下是解析图。")
        + paragraph("", 3)
        + paragraph("2. 选择符合题意的一项。", 4, 5)
    )
    docx = io.BytesIO()
    with zipfile.ZipFile(docx, "w") as archive:
        archive.writestr("word/document.xml", (
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
            'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            f"<w:body>{body}</w:body></w:document>"
        ))
        relationship = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"
        rels = [
            f'<Relationship Id="rId{index}" Type="{relationship}" Target="media/image{index}.png"/>'
            for index in range(1, 5)
        ]
        rels.append(f'<Relationship Id="rId5" Type="{relationship}" TargetMode="External" Target="https://example.test/a.png"/>')
        archive.writestr(
            "word/_rels/document.xml.rels",
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + "".join(rels) + "</Relationships>",
        )
        for index, image in enumerate(images, start=1):
            archive.writestr(f"word/media/image{index}.png", image)
    return docx.getvalue(), images


def test_extract_docx_keeps_raster_bytes_and_excludes_answer_and_external_images_from_question_refs():
    docx, images = docx_bank()
    result = extract_docx_figures(docx)
    assert "根据两张示意图选择对应结构。〔DOCX 题图 F001〕\n〔DOCX 题图 F002〕" in result.text
    assert "答案：以下是解析图。\n〔DOCX 参考图 F003〕" in result.text
    assert result.missing == 1
    assert list(result.question_refs) == ["F001", "F002", "F004"]
    assert list(result.explanation_refs) == ["F003"]
    assert len({asset["id"] for asset in result.assets}) == len(images)
    for asset, original in zip(result.assets, images):
        assert asset["mimeType"] == "image/png"
        assert (asset["width"], asset["height"]) == (16, 9)
        assert base64.b64decode(asset["dataUrl"].split(",", 1)[1]) == original


def test_binds_figures_immediately_after_a_unique_stem_when_model_omits_refs():
    stem = "根据两张示意图选择对应结构。"
    text = f"1. {stem}〔DOCX 题图 F001〕\n〔DOCX 题图 F002〕\n答案：B\n〔DOCX 参考图 F003〕"
    question = {"stem": stem, "raw": stem, "options": []}
    bind_docx_figures([question], text, {"F001": "left", "F002": "right"})
    assert question["figureAssetIds"] == ["left", "right"]

    ambiguous = [{"stem": stem, "raw": stem, "options": []} for _ in range(2)]
    bind_docx_figures(ambiguous, text, {"F001": "left", "F002": "right"})
    assert all("figureAssetIds" not in question for question in ambiguous)


def test_source_blocks_keep_figures_with_continued_question_text_and_solution():
    text = (
        "三、简答题\n1．说明左侧结构。\n进一步比较两个方案。\n〔DOCX 题图 F001〕\n"
        "解：以下是计算过程。\n从第一步继续。\n〔DOCX 参考图 F002〕\n"
        "2．说明右侧结构。\n〔DOCX 题图 F003〕"
    )
    left = {"stem": "说明左侧结构。\n进一步比较两个方案。", "raw": "说明左侧结构。", "options": [], "figureRefs": ["F003"]}
    right = {"stem": "说明右侧结构。", "raw": "说明右侧结构。", "options": []}
    bind_docx_figures([left, right], text, {"F001": "left", "F003": "right"}, {"F002": "solution"})
    assert left["figureAssetIds"] == ["left"]
    assert left["explanationFigureAssetIds"] == ["solution"]
    assert right["figureAssetIds"] == ["right"]


def test_docx_import_binds_original_images_in_order_and_keeps_uncertain_claims_unassigned(tmp_path):
    docx, _ = docx_bank()

    def upstream(request):
        assert request.url.host == "model.test"
        if json.loads(request.content)["messages"][0]["content"].startswith("你负责在切题之前"):
            return httpx.Response(200, json={"choices": [{"message": {
                "content": '{"toolCalls":[{"name":"organize_questions"}]}'}}]})
        content = json.loads(request.content)["messages"][1]["content"]
        assert all(part["type"] == "text" for part in content)
        assert "〔DOCX 题图 F001〕" in content[0]["text"]
        assert "〔DOCX 参考图 F003〕" in content[0]["text"]
        assert "figureRefs" in content[-1]["text"]
        answer = {"hasMore": False, "questions": [
            {
                "type": "choice", "stem": "根据两张示意图选择对应结构。〔DOCX 题图 F001〕",
                "options": [{"label": "A", "text": "见题图 F002"}, {"label": "B", "text": "进程"}],
                "answer": "A", "answerSource": "source", "sourceLabel": "选择题 1",
                "figureRefs": ["F002", "F001", "F003", "F004", "F222"],
            },
            {
                "type": "short", "stem": "解释上下文切换。", "answer": "保存并恢复状态。",
                "answerSource": "source", "sourceLabel": "简答题 2", "figureRefs": ["F004"],
                "explanation": "原文给出的解析。",
            },
        ]}
        return httpx.Response(200, json={
            "choices": [{"finish_reason": "stop", "message": {"content": json.dumps(answer, ensure_ascii=False)}}],
        })

    service = AiImportService(tmp_path / "ai.sqlite", transport=httpx.MockTransport(upstream))
    service.store.save({
        "provider": "openai", "generator": "api", "baseUrl": "https://model.test/v1",
        "model": "mock-model", "apiKey": "mock-api-key",
    })
    app = FastAPI()
    app.include_router(create_ai_router(service))

    async def upload():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            response = await client.post("/api/ai/imports", files={
                "file": ("figures.docx", docx, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
            })
            assert response.status_code == 202
            job_id = response.json()["id"]
            if task := service.tasks.get(job_id):
                await task
            return (await client.get(f"/api/ai/imports/{job_id}")).json()

    job = asyncio.run(upload())
    assert job["status"] == "complete", job["error"]
    result = job["result"]
    assets = [asset["id"] for asset in result["figureAssets"]]
    assert len(assets) == 4
    assert result["unassignedFigureAssetIds"] == assets[3:]
    first, second = result["questions"]
    assert first["stem"] == "根据两张示意图选择对应结构。"
    assert first["figureAssetIds"] == assets[:2]
    assert first["explanationFigureAssetIds"] == assets[2:3]
    assert first["options"][0]["text"] == "见题图 2"
    assert "figureAssetIds" not in second
    assert "figureRefs" not in first and "figureRefs" not in second
    assert any("1 张原图无法可靠定位" in warning for warning in result["importWarnings"])
    assert any("1 个内嵌图片引用无法读取" in warning for warning in result["importWarnings"])


def test_extract_docx_tracks_question_boundaries_inside_table_cells():
    images = [png("red"), png("blue")]
    docx = io.BytesIO()
    with zipfile.ZipFile(docx, "w") as archive:
        archive.writestr("word/document.xml", (
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
            'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
            'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>'
            '<w:tbl><w:tr><w:tc>'
            '<w:p><w:r><w:t>1. 第一题题干。</w:t></w:r></w:p>'
            '<w:p><w:r><w:t>答案：第一题解析</w:t></w:r><w:r><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:r></w:p>'
            '<w:p><w:r><w:t>2. 第二题题干。</w:t></w:r><w:r><w:drawing><a:blip r:embed="rId2"/></w:drawing></w:r></w:p>'
            '</w:tc></w:tr></w:tbl>'
            '</w:body></w:document>'
        ))
        rel_type = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"
        archive.writestr(
            "word/_rels/document.xml.rels",
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            f'<Relationship Id="rId1" Type="{rel_type}" Target="media/image1.png"/>'
            f'<Relationship Id="rId2" Type="{rel_type}" Target="media/image2.png"/>'
            '</Relationships>',
        )
        archive.writestr("word/media/image1.png", images[0])
        archive.writestr("word/media/image2.png", images[1])

    result = extract_docx_figures(docx.getvalue())
    assert list(result.explanation_refs) == ["F001"]
    assert list(result.question_refs) == ["F002"]
    questions = [{"stem": s, "raw": s, "options": []} for s in ("第一题题干。", "第二题题干。")]
    bind_docx_figures(questions, result.text, result.question_refs, result.explanation_refs)
    assert questions[0]["explanationFigureAssetIds"] == [result.assets[0]["id"]]
    assert "figureAssetIds" not in questions[0]
    assert questions[1]["figureAssetIds"] == [result.assets[1]["id"]]


def _document(body):
    source, _ = docx_bank()
    output = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(source)) as original, zipfile.ZipFile(output, "w") as archive:
        for name in original.namelist():
            data = original.read(name)
            if name == "word/document.xml":
                data = data.decode().split("<w:body>")[0] + (
                    '<w:body xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" '
                    'xmlns:v="urn:schemas-microsoft-com:vml">' + body + "</w:body></w:document>"
                )
            archive.writestr(name, data)
    return output.getvalue()


def _p(text, image=None):
    drawing = f'<w:drawing><a:blip r:embed="rId{image}"/></w:drawing>' if image else ""
    return f"<w:p><w:r><w:t>{text}</w:t>{drawing}</w:r></w:p>"


def _cell(text, properties="", image=None):
    return f"<w:tc><w:tcPr>{properties}</w:tcPr>{_p(text, image)}</w:tc>"


def test_word_spans_preserve_logical_columns_and_do_not_read_continuations_twice():
    span = '<w:gridSpan w:val="2"/>'
    continuation = _cell("", span + '<w:vMerge w:val="continue"/>')
    merged = _cell("甲|乙", span + '<w:vMerge w:val="restart"/>', 1)
    table = (
        '<w:tbl><w:tblGrid><w:gridCol/><w:gridCol/><w:gridCol/></w:tblGrid>'
        f'<w:tr>{merged}{_cell("数值")}</w:tr>'
        f'<w:tr>{_cell("重复内容", "<w:vMerge/>", 1)}{_cell("11")}</w:tr>'
        f'<w:tr>{continuation}{_cell("12")}</w:tr>'
        f'<w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr>{_cell("末行")}</w:tr></w:tbl>'
    )
    data = _document(table)
    expected = "| 甲\\|乙 |  | 数值 |\n| --- | --- | --- |\n|  |  | 11 |\n|  |  | 12 |\n|  | 末行 |  |"
    assert extract_docx_text(data) == expected
    result = extract_docx_figures(data)
    assert result.text == expected.replace("乙", "乙〔DOCX 题图 F001〕")
    assert list(result.question_refs) == ["F001"]


def test_textbox_alternate_content_uses_one_branch_and_keeps_separate_paragraph_roles():
    paragraphs = _p("1. 观察题图。", 1) + _p("解析：如图。", 2)
    box = f"<w:txbxContent>{paragraphs}</w:txbxContent>"
    data = _document(
        '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="a"><w:drawing>'
        + box + '</w:drawing></mc:Choice><mc:Fallback><w:pict><v:textbox>'
        + box + '</v:textbox></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>'
        '<mc:AlternateContent><mc:Choice Requires="v"><v:unknown/></mc:Choice>'
        '<mc:Fallback>' + _p("2. 继续。", 3) + '</mc:Fallback></mc:AlternateContent>'
    )
    assert extract_docx_text(data) == "1. 观察题图。\n解析：如图。\n2. 继续。"
    result = extract_docx_figures(data)
    assert result.text == "1. 观察题图。〔DOCX 题图 F001〕\n解析：如图。〔DOCX 参考图 F002〕\n2. 继续。〔DOCX 题图 F003〕"
    assert list(result.question_refs) == ["F001", "F003"]
    assert list(result.explanation_refs) == ["F002"]


def test_bind_flattened_prompt_and_numbered_table_rows_without_using_numeric_data_as_questions():
    data = _document(
        _p("三、简答题") + _p("1. 根据下表，") + _p("说明变化原因。")
        + f'<w:tbl><w:tr>{_cell("次数")}{_cell("图片")}</w:tr>'
        + f'<w:tr>{_cell("2")}{_cell("", image=1)}</w:tr></w:tbl>'
        + _p("解：见图。", 2)
        + f'<w:tbl><w:tr>{_cell("2. 请比较两幅图。")}{_cell("", image=3)}</w:tr>'
        + f'<w:tr>{_cell("3. 写出结论。")}{_cell("", image=4)}</w:tr></w:tbl>'
    )
    result = extract_docx_figures(data)
    questions = [{"stem": s, "raw": s, "options": []}
                 for s in ["根据下表，说明变化原因。", "请比较两幅图。", "写出结论。"]]
    bind_docx_figures(questions, result.text, result.question_refs, result.explanation_refs)
    ids = [a["id"] for a in result.assets]
    assert [q.get("figureAssetIds") for q in questions] == [[ids[0]], [ids[2]], [ids[3]]]
    assert questions[0]["explanationFigureAssetIds"] == [ids[1]]


def test_table_markers_stay_in_their_cells_with_local_figure_numbers():
    text = "1. 从表中读数。\n| 甲 | 乙 |\n| --- | --- |\n| 〔DOCX 题图 F004〕 | 〔DOCX 题图 F008〕 |"
    question = {"stem": text[3:], "raw": text, "options": []}
    bind_docx_figures([question], text, {"F004": "red", "F008": "blue"})
    assert question["figureAssetIds"] == ["red", "blue"]
    for field in ("stem", "raw"):
        assert question[field].endswith("| 见题图 1 | 见题图 2 |")

def test_shared_opening_lines_need_a_unique_continuation_before_binding():
    text = "1. 根据下表。\n说明原因。\n〔DOCX 题图 F001〕\n2. 根据下表。\n计算结果。\n〔DOCX 题图 F002〕"
    questions = [{"stem": "根据下表。\n" + s, "raw": "根据下表。", "options": []}
                 for s in ("计算结果。", "说明原因。")]
    bind_docx_figures(questions, text, {"F001": "left", "F002": "right"})
    assert [question["figureAssetIds"] for question in questions] == [["right"], ["left"]]
