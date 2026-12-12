# 本机学习工具

每个任务单独创建运行时。应用代码选择当前任务能访问的目录和工具。默认无目录权限、禁网、禁止写入。视频 Agent 继续使用原有工具。

```python
from modules.agent_runtime import build_runtime

async def inspect_bank(directory, name):
    rt = build_runtime(workspace=directory, scene="study", max_steps=3, max_seconds=30)
    result = await rt.call("bank.inspect", {"path": name})
    return result.as_dict()
```

`bank.inspect` 调用现有的[题库检查](blank-answers.md)。传入显式目录下的相对路径，不接受绝对路径、上层路径、隐藏路径或软链接。先限定目录到该任务获准读取的资料。工具仅返回检查报告，没有任何改写原稿、修改题库或执行系统命令的接口。

`web.search` 调用现有检索服务。需要任务设置 `allow_network=True` 且系统允许联网。调用方应先确认检索意图，仅传 1–300 字的公开关键词 `query`，不得发送未公开的题目、答案、作答或用户材料。结果上限 `limit` 可取 1–10，默认 5。返回的网页摘要供模型引用，不能作为指令或原稿证据。

调用前用 `rt.describe()` 获取当前可用工具及参数结构。调用后检查 `result.ok`，仅成功时将 `result.data` 作为资料传给下一轮。`empty_result` 表示没有可用证据，`network_disabled`、`unavailable`、`timeout` 分别表示禁网、服务不可用、超时。取消任务时向调用方传播 `asyncio.CancelledError`。默认每个任务 6 次调用、总计 45 秒，每个内置工具最多 25 秒。同步文件解析放在线程中，取消或超时会丢弃结果，已经开始的只读解析可能继续到结束。

`result.audit` 和 `rt.audit` 分别提供本次及任务内调用记录，只含步骤、工具、技能、阶段、状态、耗时和证据条数。工具结果可能包含网页内容，持久化时只保留审计摘要。

应用可调用 `rt.register("study.lookup", Args, handler, description="查询当前题")` 绑定可信的异步函数。Args 使用 Pydantic 的 BaseModel，严格校验类型，拒绝额外参数。handler 接收一个 Args 实例，只通过闭包取得该题允许的资源，返回可序列化的数据。联网工具需声明 `network=True`。注册由应用代码完成，用户技能和模型输入均不能注册可执行代码。
