# AI 短剧制作 Agent 服务端技术设计

设计版本 v0.1 · 2026-11-23 · 对应 [PRD v0.1](https://chatgpt.com/library?file_id=libfile_2c28b1c25af48191b8bc6e66edbea227&account_id=personal) · 配套《客户端技术设计》

## 1. 现状与设计目标

StoryPilot 当前用 Node.js 24、原生 HTTP 和 SQLite WAL。`src/story.mjs` 管理项目、故事记录、修订和证据，`src/jobs.mjs` 支持原文抽取、大纲和场次文本任务。现有 `/api/projects/:pid/export/json|md` 导出文本制作资料。以下媒体接口、工作台和 ZIP 输出是本次新增设计。

首版在同一服务内增加制作模块，复用项目、已批准剧集与场次编号、来源证据和文本模型。一个制作剧集绑定一个既有 episode。在“粘贴剧本”入口一次保存 episode 与制作剧集，直接编辑的剧本有独立版本；从既有定稿进入时，把内容复制成初始剧本快照，记录来源修订。后续由用户显式导入新修订。一个生成渠道提供参考图、分镜图和首帧图生视频，允许同时上传现有素材。导出制作 ZIP，由外部剪辑软件完成 MP4。

| 模块 | 职责与落点 |
| --- | --- |
| HTTP | `server.mjs` 接入制作路由，统一项目归属、输入验证和错误格式 |
| 制作域 | 项目内管理剧本、分镜草案、镜头版本、素材引用及选用关系 |
| Agent | 通过 Harness 读取剧集快照、生成分镜或改动草案。模型输出经过结构验证和证据核验后保存 |
| 媒体任务 | 独立媒体任务表和 Worker，沿用 SQLite 事务与租约模式。Provider 负责提交、查询、下载和能力声明 |
| 文件与导出 | 本地文件目录保存二进制，SQLite 保存元数据、输入快照、导出清单。导出由本地队列处理 |

现有文本任务的 kind 仅覆盖 extract、outline、script，新增媒体任务单独持久化。首版沿用单进程和同源回环地址。外部创作者试用采取各自本地实例，远程共享部署需要身份认证及项目隔离后再开放。

## 2. 数据与版本约定

以下是拟增逻辑表名。所有资源查询由路由中的 projectId 限定，写入时再校验 episodeId 和关联对象归属。

| 对象 | 结构与约束 |
| --- | --- |
| production_episodes / script_revisions | 绑定项目和既有 episode；保存当前剧本版本、镜头顺序。剧本正文不可变修订，以 revisionId 引用。 |
| shots / shot_revisions | shotId 稳定，播放顺序独立存储。镜头修订包含动作、台词、景别、时长、生成提示、资产引用、剧本文段及字幕片段（text、startMs、endMs）。镜头保存当前修订以及已选首帧、视频、音频的版本指针。 |
| assets / asset_versions | 角色、场景、道具共享资产。资产有选用版本，版本关联文件及来源任务。修改参考图时创建新版本，再切换资产指针。 |
| media_versions / media_inputs | 候选或历史媒体。保存实际的首帧、参考图、规范化提示词、生成参数和当时的镜头修订。上传补录当前镜头修订，并记录来源为人工上传，资产依赖未知时标为待核实。 |
| production_drafts | type 为 storyboard 或 revision，记录依据的剧本版本、镜头基线、证据、建议及结构化操作。状态为 open、applied、discarded。 |
| generation_plans / media_jobs / exports | 生成计划冻结目标与报价信息。媒体任务保存请求快照、客户端幂等标识、供应商任务号及状态。导出保存不可变清单、确认项与 ZIP 文件。 |

制作接口使用 `episodeRevisionId` 作工作区快照校验。剧本、镜头、顺序、参考素材选用、候选选用发生变化时推进该标识。任务状态和候选自动入库属于后台进度，使用任务版本独立更新。创建候选不会更新选用指针。首版用整集快照做乐观并发，出现冲突时按新版重新算影响。

剧本证据保存 `scriptRevisionId + startOffset + endOffset + quote`。偏移为 UTF-16 半开区间，服务端对照冻结正文校验，一并返回客户端。没有有效原文时可以保存为“待核实”建议，界面不展示可跳转证据。

## 3. 两条核心业务链路

### 3.1 首次制作

1. 保存剧本后启动文本任务生成 storyboard 草案。输入绑定剧本版本。任务输出结构化镜头，业务层校验顺序、时长、来源片段和实体引用。创作者可先改草案，应用后再形成正式镜头和顺序。
2. 用户创建或上传角色、场景、道具，镜头通过资产 ID 复用选用版本。提交生成计划时解析为实际素材版本。分镜首帧描述交待动作开始前的画面，视频提示单独描述随后发生的动作。
3. 预检生成计划。服务端检查目标、数量、供应商能力、费用和必需输入，返回有效期和报价状态。确认计划才入队。分镜图可多镜头提交，每个镜头单独生成任务。视频任务只接收已选定且与当前画面输入兼容的首帧。
4. 成功结果写入候选区。用户把候选选入首帧、视频或音频轨。历史版本按相同选择接口恢复，恢复旧输入对应的产物时显示待复核。

### 3.2 剧情修改

以 S02 从“把账本交给店员”改为“藏进包里”为例，Agent 读取当前剧本和全剧分镜，生成草案，提示 S03 或 S05 中仍存在“店员翻账本”的动作，并附原文证据。候选方案可以修改后续动作或插入交接镜头。后端另行查出 S02 旧视频使用的实际输入。响应分开返回 `dependencyImpacts` 和 `storyWarnings`，前者由版本引用验证，后者由创作者判断。

应用草案时，在同一事务中校验基线、写镜头或顺序新版本、标记草案已应用。此操作完成分镜保存。媒体生成走下一张独立计划，由创作者勾选要重做的镜头。旧视频继续可预览。后台产生的新候选与当前镜头不匹配时，标记对应旧输入并保留历史。

过时判断按媒体的实际输入比较。只改景别时，分镜图及基于该画面的旧视频待复核，音频按自己的输入判断。只改剧本文本时，提示复核有关分镜，暂按已确认镜头和现有产物展示。换定妆图时，通过分镜图依赖向视频传递，给出镜头列表及原因。人工上传且无生成来源的材料可由用户确认是否仍适用，导出清单记录这一确认。

## 4. 客户端接口契约

基址 `/api/projects/{projectId}/production`，以下 B 表示该基址。本地现有 GET / POST 约定继续使用。JSON 使用 camelCase，时间用 UTC ISO 8601，时长用毫秒，ID 是不透明字符串。

| 请求 | 输入与结果 |
| --- | --- |
| `GET B/episodes` / `POST B/episodes` | 列表，或提交 `title`、`scriptText`，也可按 `sourceEpisodeId` 从已有剧集初始化。返回 episodeId 和 episodeRevisionId。 |
| `GET B/episodes/{e}` | 返回剧本、镜头播放顺序、各镜头修订和选用媒体、资产索引、打开的草案及活跃任务摘要。 |
| `POST B/episodes/{e}/script-versions` | `baseEpisodeRevisionId、text`。返回新剧本版本和关联分镜复核提示。 |
| `POST B/episodes/{e}/drafts` / `GET B/drafts/{d}` | 传 `type、request、baseEpisodeRevisionId`。创建异步文本任务并返回 draftId、taskId。以草案详情取任务状态、差异和证据；任务完成后草案进入 open。 |
| `POST B/drafts/{d}/edit` / `apply` / `discard` | 编辑提交结构化镜头操作，支持新增、字段更新、重排和字幕区间。应用提交 `baseEpisodeRevisionId、draftRevisionId`，返回新工作区版本。手动编辑镜头也使用同一保存规则。 |
| `POST B/episodes/{e}/assets` / `POST B/episodes/{e}/uploads` | 登记角色、场景、道具。上传用 multipart，明确目标镜头或资产、媒体类型及工作区基线，返回候选版本。 |
| `GET B/shots/{s}/versions` / `POST B/shots/{s}/selection` / `POST B/assets/{a}/selection` | 查询历史。选择请求带 `baseEpisodeRevisionId、mediaVersionId、slot`，slot 为 frame、video 或 audio。资产选择传 `assetVersionId`。 |
| `POST B/episodes/{e}/generation-plans` | `baseEpisodeRevisionId、kind、targets`。返回 `planId、expiresAt、targets、estimatedCost、blockers`，kind 为 referenceImage、frame 或 video。 |
| `POST B/generation-plans/{p}/submit` | 传 `Idempotency-Key` 和计划确认信息 `acknowledgeUnknownCost`。202 返回媒体任务列表。重复请求返回原结果。 |
| `GET B/episodes/{e}/tasks` / `GET B/tasks/{t}` / `POST B/tasks/{t}/retry` | 返回 `taskId、kind、state、updatedAt、resultVersionId、allowedActions、error`。retry 传 `mode`，按状态区分恢复查询、重新下载或再次提交。 |
| `POST B/episodes/{e}/export-plans` / `POST B/export-plans/{p}/submit` | 预检并返回阻断项、待复核项和清单。提交传 `acknowledgedIssueIds` 和 `Idempotency-Key`，返回 exportId。 |
| `GET B/episodes/{e}/exports` / `GET B/exports/{x}` / `GET B/exports/{x}/download` | 查看导出记录和任务状态。成功后下载 ZIP。媒体预览走 `GET B/media/{v}/content`，支持视频 Range。 |

草案和计划携带各自的基线。`submit` 先查同键请求是否已受理，再校验过期与基线。409 表示版本、计划或幂等请求冲突，返回机器码与当前版本，客户端重新预检。422 表示校验失败，details 标出字段或镜头。错误沿用现有 `{error,message,details}` 和 `X-Request-Id`。已创建任务的响应统一返回 ID，客户端按 ID 查询最新状态。

## 5. 异步任务与恢复

| state | 处理规则 |
| --- | --- |
| queued → submitting → providerRunning | Worker 用带 token 的租约认领。外部调用前持久化内部请求标识，拿到 providerJobId 即写库。轮询按供应商能力和退避执行。 |
| submissionUnknown | 请求可能被供应商接收。优先按任务号或请求标识找回，供应商支持同键重试时可用原键；仍无从核实则等待用户显式确认再次付费提交。 |
| downloading → downloadFailed | 已生成但下载失败时保留 providerJobId。重试刷新原结果并重新下载，沿用原任务。 |
| succeeded / failed | 写入候选后标成功。确定失败时记录阶段与原因。可恢复操作由 allowedActions 返回。 |

用户确认同一计划时，计划状态、幂等记录及全部任务在一个 SQLite 事务提交。用计划 ID 保证同一计划只入队一次。内容相同但用户主动“再生成”时，创建新计划。租约失效后由后续 Worker 接管已知外部任务，旧 token 禁止更新任务与选用状态。内容文件先写临时文件、校验大小和格式后原子落位，再提交候选记录。重复下载用同一任务结果唯一键合并，失败临时文件定期清理。

费用展示返回货币、计费单位和估算依据。无法估算时明确标为未知，由创作者确认。模型密钥只存在服务端。上传验证类型、体积和内容，文件名由服务端生成，日志保留请求 ID、任务 ID、阶段、耗时与费用，避免记录完整剧本和密钥。

## 6. 导出与验收

预检冻结镜头顺序、媒体版本、字幕区间和可选音频。缺少已选视频或文件损坏时阻断，旧产物按预检项确认。每条字幕校验在片段实际时长内，累加前面片段的实际时长生成 SRT。导出使用同一冻结清单读取文件，检查播放顺序与命名，生成 `clips/`、`audio/`、`subtitles.srt`、`manifest.json`。同一导出可以再次下载，后续编辑生成新导出。

| PRD 验收 | 服务端覆盖 |
| --- | --- |
| AC-01 | 夹具全链路验证媒体版本、文件、时长和 SRT。真实样片通过外部剪辑验证两版 MP4 是否可播放。 |
| AC-02、AC-03 | 单镜头重做、换定妆图、恢复旧版本，断言实际依赖和其它镜头选用指针。 |
| AC-04 | 修改账本去向，核对原文证据、草案冲突保护及获批镜头入队范围。 |
| AC-05、AC-06 | 注入重复提交、进程中断、旧结果迟到、下载失败，检查幂等、租约和下载恢复。 |

实施顺序为数据迁移和工作区读写、两镜头媒体链路、草案和导出、完成 6–8 镜头实拍验证。供应商、单集预算、上传体积和外部部署方式在两镜头试制后定。
