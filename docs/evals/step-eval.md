# 步骤卡批量跑分与人工核对

`backend/scripts/evaluation/step_eval.py` 把一批真实教程交给一个正在运行的帧寻后端：导入、生成步骤卡、（后端有的话）步骤卡自检，然后汇总成表格，再生成一页可离线打开的核对页，逐张看图上的框对不对。

## 起一个不影响日常使用的测试后端

```bash
API_PORT=8011 WEB_PORT=5191 GONGJING_DATA_DIR=/tmp/zx-eval ./dev.sh
```

每条视频的导入、步骤卡和自检都会调用这个后端配置的模型（自检算一次提问），B 站链接需要网络。

## 准备链接文件

每行一个链接，后面可以跟 ` #ID` 和注释；空行和 `#` 开头的行跳过：

```
https://www.bilibili.com/video/BV1oZ42187Pe/ #EX01   # 数据透视表 100 s
https://www.bilibili.com/video/BV1x7DHYBE3s/?p=10 #C403
```

## 运行

```bash
cd backend
uv run python -m scripts step_eval --urls urls.txt --out ../runs/step-eval-2026-11-30 --api http://127.0.0.1:8011
```

可选 `--sampling auto|quick|standard|fine`。一条失败只记下原因，接着跑下一条；有失败时退出码为 1。

## 结果

| 文件 | 内容 |
| --- | --- |
| `summary.csv` | 每条一行：步骤数、`reach`（最后一步时间 / 视频时长，看是否整理到结尾）、`in_order`（时间是否单调）、`quoted`（动作里带「」的步数）、`marked`（图上有框的步数）、自检的漏步 / 顺序 / 缺参数条数、耗时、失败原因。用 Excel 直接打开 |
| `<ID>/steps.json`、`review.json`、`job.json` | 后端原样返回的内容 |
| `<ID>/pictures/NN.jpg` | 每一步的画面：框是在哪张图上找到的就存哪张 |
| `review.html` | 每张卡配图、画框，选「对 / 不精确 / 错 / 应标未标」，页面上方实时计数；「导出 CSV」保存选择（只存在页面里，刷新会丢） |

## 人工核对的口径

- **对**：框住的就是这一步要点的控件。
- **不精确**：框住的是对的字，但要点的是旁边的东西（例如框了「现有工作表」，要点的是它下面的输入框）。
- **错**：框到了别处（字幕、标题栏、同名的其他位置）。
- **应标未标**：动作里写了控件名，画面上也看得到，但没有框。
