from __future__ import annotations

from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from .. import workbench
from .browser_models import browser_ocr_manifest_payload, browser_ocr_model_response
from .config import CORS_ORIGINS
from .jobs import OcrJobService
from .ocr_core import OcrPathError, TEMP_ROOT, configure_ocr_runtime, ensure_not_c_drive
from .ocr_engine import OcrEngineManager
from .ai_import import AiImportService, create_ai_router
from .code_judge import router as code_judge_router
from .code_completion import router as code_completion_router
from .answer_assist import router as answer_assist_router
from .code_review import router as code_review_router
from .language_review import router as language_review_router
from .local_models import create_local_models_router


configure_ocr_runtime()

engine_manager = OcrEngineManager()
ocr_jobs = OcrJobService(engine_manager)

app = FastAPI(title="Review Slide Tool OCR", version="0.3.0")
ai_service = AiImportService()
app.include_router(create_ai_router(ai_service))
app.include_router(code_judge_router)
app.include_router(code_completion_router)
app.include_router(answer_assist_router)
app.include_router(code_review_router)
app.include_router(language_review_router)
app.include_router(create_local_models_router())
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(OcrPathError)
async def invalid_ocr_storage(_, exc: OcrPathError) -> JSONResponse:
    return JSONResponse(status_code=503, content={"detail": str(exc)})


@app.post("/api/workbench")
async def build_workbench(data: workbench.WorkbenchRequest | workbench.ReviewRequest):
    if workbench.visual(data):
        from .language_review import review_workbench_images
        return await review_workbench_images(data)
    return await ai_service.request_answer_model(
        data.model_dump(exclude={"images"}, exclude_none=True), workbench.messages(data)[0]["content"], "只回复完整的 JSON 对象。",
        lambda raw: workbench.parse_workbench(raw, data), "练习题",
    )


@app.get("/api/health")
def health() -> dict[str, object]:
    return {
        "ok": True,
        "runtimeRoot": str(ensure_not_c_drive(TEMP_ROOT)),
        "engineLoaded": engine_manager.engine_loaded,
        "engineError": engine_manager.engine_error,
    }


@app.post("/api/ocr/import")
async def import_ocr_file(file: UploadFile = File(...)) -> JSONResponse:
    return JSONResponse(await ocr_jobs.import_file(file))


@app.get("/api/ocr/jobs/{job_id}")
def get_ocr_job(job_id: str, after_page: int = Query(0, alias="afterPage", ge=0)) -> JSONResponse:
    return JSONResponse(ocr_jobs.get_payload(job_id, after_page=after_page))


@app.get("/api/ocr/browser/manifest")
def browser_ocr_manifest() -> dict[str, object]:
    return browser_ocr_manifest_payload()


@app.get("/api/ocr/browser/models/{filename}")
def browser_ocr_model(filename: str):
    return browser_ocr_model_response(filename)


@app.exception_handler(HTTPException)
async def http_exception_handler(_, exc: HTTPException) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
