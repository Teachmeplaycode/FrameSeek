# 个人知识库协作与引用约定

[任务总览 #269](https://github.com/Teachmeplaycode/ZhenXun-GongJing-Video-Tutorial-Helper/issues/269) 记录认领和交付进度。合并前先看提交基线，避免在别人的目录切分支或对正在运行测试的工作树做变更。

## 谁改哪里

| 任务 | 负责范围 | 向集成人交付 |
| --- | --- | --- |
| #270 | 后端模块与离线工具 | 启动、旧命令兼容和迁移验证 |
| #271、#272 | 桌面目录、公共引用与工作空间入口 | 下述文件接口与合成数据 |
| #273 | `backend/modules/library/`、对应测试 | 按账号授权的目录与附件接口，提供 router 工厂，由集成人注册 |
| #274 | `front/src/library/editor/`、对应测试 | 默认导出 `NoteEditor.jsx`，属性为 `{document, value, onChange, onSave, readAsset, onFollowLink}` |
| #275、#276 | `front/src/library/embeds/` 和 `outline/` | 资源组件和导图，输入由父组件提供 |
| #277、#278 | 跨课程索引、练习桥接与错题回跳 | 每题记录引用，复用用户已采纳版本 |
| #279、#280 | `backend/modules/learning/` 与 Agent 工具 | 离线错因样例、可控联网、预览后写入 |
| #281 | 工作空间集成测试 | 双目录与双账号、引用失效、拒绝覆盖、复盘和再练 |

认领时写明 Issue、分支、文件范围和基线 SHA。一个工作树只承载一个分支，验证时保持提交不变。公共入口、路由、锁文件改动由集成人协调。交付时附提交、测试命令与结果、限制和证据，未通过联调的任务保持打开。生产上线由主线验收流程决定。

## 读写约定

- 桌面主进程持有用户选择的路径。渲染层的 `library.listRoots()` 返回 `[{id,name}]`。同名根目录通过 id 区分。移除授权不删除文件。网页端由服务端从登录会话确定所有者，每次读写都检查授权，不接受客户端指定所有者。
- `list(rootId, path = '')` 返回 `[{name,path,kind,editable}]`。kind 为 file 或 directory。路径按根目录相对定位，用斜杠分隔，不得传绝对路径、父级穿越或链接到授权范围外。
- `read(rootId,path)` 和 `save(rootId,path,text,revision)` 返回 `{rootId,documentId,path,text,revision}`。版本冲突保留本地草稿，由用户决定后续操作。编辑组件只更新 value，保存由父级负责，Agent 不直接写磁盘。
- 同目录或父目录移动保留文档标识，复制产生新标识。文件身份无法核对时保留旧引用并提示重新定位。文件夹不挂载时不可读取，重新授权不凭同名自动继承旧权限。
- 网页端存储与本地磁盘相互独立。开发测试使用临时目录和合成资料，OBS 仍归 #224。

## 来源与回跳

`front/src/library/sources.mjs` 中的 `sourceRef(document, options)` 只取白名单字段。例如下面的引用表示某一版笔记中引用的视频片段。

```json
{"rootId":"r1","documentId":"d1","revision":"v1","sectionId":"s1","assetId":"a1","startMs":1500,"endMs":6000}
```

章节、附件与时间范围为可选项。时间使用整数毫秒，起点包含、终点不含。引用中无文件路径或全文。调用者只把当前用户有权访问的候选文档交给 `resolveSource`，且每个文档只传所查版本的一份记录。章节和附件分别由 `sections[].id` 与 `assets[].id` 标识，视频附件还需 `kind: "video"`。仅在 exact 时跳转。changed 让用户选择原版或重新定位，missing 提示缺失，ambiguous 请求消歧，invalid 拒绝错误引用。历史版本存储由各适配器另行实现。

## 可复现验收

两个目录各建一篇同名文件，移动其中一篇，再用外部编辑器改写它。旧草稿不能覆盖磁盘。同一标题出现两次时只定位到指定章节。用同一访问序列的不同作答检查推荐依据。联网候选不带原答卷，未核实片段不标时间。单独验证不同用户之间不可互查。

