# 正式发布验收证据检查

在「项目验收」中录入真实审片、试用、客户端和同题对照。从每个参与验收的项目点「下载验收记录」。保留导出的 JSON，逐笔核对费用，再制作一份 `release.json` 将试拍、返工、运行记录和发布产物关联到这些项目。然后运行以下命令。

```sh
node scripts/verify-release-evidence.mjs release.json project-a.json project-b.json project-c.json
```

报告包含 AC-01 至 AC-08 的结果、具体缺项、首轮可用镜头数和独立试用统计。退出码 `0` 表示所提供材料通过结构与一致性校验，`1` 表示有验收缺项，`2` 表示输入文件错误。只传入 `{"version":"待验收"}` 文件即可取得待办清单。附加的测试项目可作为单独的验收 JSON 传入。每个项目使用一次最新导出。

凭证字段填写实际任务号、截图编号、文件路径或内部验收记录编号，留空会显示缺项。检查器根据导出数据比较版本、逐次媒体提交和账单，并读取审片人、试用和客户端记录。保留原始媒体、供应商账单和录屏供发布评审抽查。这个命令离线运行，无法核实凭证真伪、打开附件或确认由不同本人完成操作。

## 在客户端检查

打开「项目验收」，可在每项 AC 下查看缺项并直接打开对应的登记表。当前项目采用实时记录。可在「导入和核对本次发布的资料」加载本次发布凭证和其他项目导出。面板提供凭证空表、缺项清单和项目验收记录下载。导入的文件在本次打开面板期间保留，关闭前下载需要留存的结果。面板与命令行检查使用相同的校验规则。

## 发行凭证表

| JSON 路径 | 采集内容 |
| --- | --- |
| `version`、`origin` | 发行版本及实际 HTTPS 服务地址。 |
| `projects[]` | 恰好三个正式项目。填写 `projectId`、`entry`、`firstFilmId`、`finalFilmId`。三个入口分别写 `idea`、`script`、`sequel`；两版成片为同集，在项目验收导出中可检索。 |
| `projects[].entryEvidence`、`playbackEvidence` | 入口、项目或剧集创建过程，以及可播放、格式、时长、声画检查记录。 |
| `projects[].modelRuns` | 分别填写 `text`、`image`、`video`、`speech` 的模型和运行证据。至少一项正式项目也记录 `vision` 的真实画面审查。 |
| `projects[].artifacts` | 用 `mp4`、`srt`、`zip` 关联实际交付文件。 |
| `projects[].budget` | `currency`、`approvedMinor`、`approvedAt`、`evidence`。时间使用带时区的 ISO 8601 格式。对照项目导出中的预算、供应商回执与每笔实际账单。 |
| `checks.editor` | `evidence` 关联剪辑操作和测量原始记录；填 `maxCutFrameDelta`、`maxSyncDeltaMs`。在项目验收面板另录 Windows/macOS × Chrome/Edge × 两视口的结果。平台名称含系统、浏览器及版本。 |
| `checks.trial` | `projectId`、`trialFilmId`、`fullFilmId`、`trialTaskId`、`baselineTaskId`、`fullTaskId`、`adoptedShotIds`（仅一镜）、`adoptedVideoVersion`、`reusedVideoVersion`、`evidence`。三类任务号填写对应生成计划的父任务 ID。无试拍基线和先试拍再整集的对照使用相同剧本、分镜、权限与模型配置。 |
| `checks.repairs.dialogue`、`checks.repairs.reference` | 各填 `projectId`、`beforeFilmId`、`afterFilmId`、`parentTaskId`、`beforeVideoVersions`、`afterVideoVersions`、`evidence`。两个版本映射的键均为六个冻结镜头 ID，值为对应视频版本 ID。 |
| `checks.repairs.controls` | `discard`、`adopt`、`revert`、`budget`、`queryTimeout`、`downloadFailure`、`renderFailure` 的证据。`checks.repairs.recoveryNewMediaCalls` 填复用成功步骤时新增媒体提交次数。 |
| `checks.trialFixture` | 统一试用任务的版本或记录编号。实际试用结果通过项目验收面板记录。相同参与者跨项目沿用同一固定代号。 |
| `checks.operations` | `twoAccountIsolation`、`restore`、`operatorHandoff`、`chargedAnomaliesReview`、`perfEvidence` 的凭证，以及 `unresolvedBillingAnomalies`、`editingSamples`、`saveSamples`、`p95EditingMs`、`p95SaveMs`。 |

审看片时，为首轮与最终版的每个镜头分别记录至少两名审片人的五项判断和时码。对标时，在同一项目用相同的素材编号、片长与修改任务及币种分别登记 StoryPilot 和即梦短剧工作室或 LTX Studio 的实际结果。项目中仍有供应商未确认的受理记录或历史未补回执条目时，先核对再提交验收材料。
