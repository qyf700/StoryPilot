# StoryPilot M1 时间线服务

Java 21、Spring Boot 4.1.3 和 PostgreSQL 17。Node 工作台默认监听 47831，时间线接口默认监听 127.0.0.1:47832。

## 启用浏览器剪辑

1. 准备 PostgreSQL 17，并为 Java 设置 `STORYPILOT_JDBC_URL`、`STORYPILOT_DB_USER`、`STORYPILOT_DB_PASSWORD`。
2. 为 Java 和 Node 设置相同的 `STORYPILOT_TIMELINE_GATEWAY_KEY`。使用随机生成的 32–128 位字母数字或 URL 安全字符。为 Node 设置 `STORYPILOT_TIMELINE_URL=http://127.0.0.1:47832`。服务分开部署时使用私网 HTTPS 地址。Java 网关保留在 Node 可访问的内部网络。
3. 用 `mvn -f backend/pom.xml package` 构建，再运行 `java -jar backend/target/storypilot-timeline-1.0.0-SNAPSHOT.jar`。从源码运行前，执行 `npm --prefix timeline-web ci` 和 `npm run build:timeline`。发行包带编译后的资源。运行 `npm start`，在剧集顶部打开「四轨剪辑」。

首次打开时按剧集当前已选视频、对白、字幕和配乐创建剪辑。也可以在已完成的有声粗剪播放器点击「在四轨继续剪辑」，保留粗剪切点，将每镜画面、对白和字幕带入轨道。反复打开同一粗剪继续使用已有时间线，切换其他粗剪时保护已保存的剪辑。Node 使用现有会话校验项目归属，再向 Java 转发范围内的请求。旧剧集在本地模式下的导入归属使用 `local`，有账号时使用原用户名。

同一剧集的本地待同步命令和选区按账号及标签页记录。保存响应丢失后可重试，刷新会重放原批次。收到冲突时可下载草稿副本，再选择载入服务器版本。制作端更新素材时，尚未编辑的剪辑可重新生成初始快照，已编辑的剪辑保留原版并提示制作端版本变化。

浏览器可试听、移动和修剪四轨内容。保存后点击「导出」，选择竖屏 1080×1920 或 720×1280，也可选横屏 1920×1080 或 1280×720。默认烧录字幕，可选切点淡黑。导出任务固定已保存版本及素材引用，按 30 fps 输出 H.264/AAC MP4、独立 UTF-8 SRT 和 ZIP 制作包。ZIP 中有裁切后的片段、使用的音频、字幕和带版本与区间的清单。刷新后可从导出记录继续查看进度和下载。合成失败可使用同一版本重试。

服务端需要 FFmpeg 5.1 或更新版本、FFprobe、libx264、libass 和中文字体。Linux 部署安装 Noto Sans CJK，Windows 使用微软雅黑。项目 Dockerfile 安装了 Noto CJK 字体。

## 离线批量导入

准备一个独立 PostgreSQL 17 数据库。通过环境变量提供 `STORYPILOT_JDBC_URL`、`STORYPILOT_DB_USER` 和 `STORYPILOT_DB_PASSWORD`。Flyway 在首次启动时创建表。选择过旧镜头级配音且数据库没有保存时长时，还需要备份的媒体目录和 FFprobe。

从项目根目录执行：

```sh
mvn -f backend/pom.xml package
node scripts/backup.mjs backup data backup
node scripts/export-legacy-timeline.mjs backup/storypilot.sqlite timeline-import.json local backup/production-media
java -jar backend/target/storypilot-timeline-1.0.0-SNAPSHOT.jar --spring.main.web-application-type=none --storypilot.timeline.import-file=timeline-import.json
```

导入工具只读 SQLite 备份。原项目有账号时使用原用户名作为归属，无账号的本地项目使用显式参数 `local`。初始快照可重复导入。无已选视频的镜头保留镜头版本，暂时没有视频片段。脚本会报告仍缺少的素材。旧配乐的循环行为由 `loop` 保存。

直接联调 Java 公共 API 时，设置 Spring Security 的启动账号 `SPRING_SECURITY_USER_NAME` 和 `SPRING_SECURITY_USER_PASSWORD`，用户名与导入的项目归属保持一致。

```sh
java -jar backend/target/storypilot-timeline-1.0.0-SNAPSHOT.jar
```

导入的轨道包含旧素材版本 ID 和时长。当前工作台从已授权的 Node 媒体地址播放已有素材。文件、成片历史、任务和旧账号凭据的整体迁移由后续阶段处理。

## API

路径为 `/api/projects/{projectId}/production/episodes/{episodeId}/timeline`。浏览器可通过 `/login` 创建 JDBC 会话。HTTP 客户端也可使用 Basic 认证。先获取 `GET /api/csrf`，保留会话 Cookie，并在保存请求发送返回的 CSRF 请求头。

| 请求 | 行为 |
| --- | --- |
| GET | 读取当前四轨快照。可传 `revisionId` 查看同一剧集的历史版本。 |
| PATCH | 以 `Idempotency-Key` 提交编辑批次。请求体包含 `baseEpisodeRevisionId`、`baseTimelineRevisionId` 和 `commands`。 |
| 409 | 若基线过期，响应返回当前版本。若批次 ID 已用于不同的请求，返回 `idempotency_key_reused`。重复发送相同请求返回首次保存的完整结果。 |
| 422 | 编辑越界时返回相关片段、对白、字幕或配乐的 `details.objectId`。 |

四轨分别为 `clips`、`dialogue`、`cues` 和 `music`。主轨按数组顺序拼接，区间左闭右开。对白和字幕相对所属片段计时，配乐按全局采样位置计时。一个主轨帧对应 1600 个音频样本。毫秒字幕切点向下取整，轨道末尾允许覆盖该帧对应的最后一个整数毫秒。增益单位为百分比。

| 命令 | 参数 |
| --- | --- |
| insertClip | `clip`、`index` |
| removeClip | `clipId`，用于撤回不含对白或字幕的插入 |
| replaceClip | `clip`，用现有 `clipId` 定位 |
| splitClip | `clipId`、全局帧 `atFrame`、可选 `newClipId` |
| joinClips | `clipId`、`rightClipId`，用于撤回相邻连续片段的分割 |
| trimClip | `clipId`、`sourceInFrame`、`sourceOutFrame` |
| moveClip | `clipId`、移除原位置后的目标 `index` |
| moveDialogue | `itemId`、`offsetSamples` |
| setCue | `cueId`、`cue`，传 `null` 删除 |
| setMusic | `itemId`、`music`，传 `null` 删除 |
| setGain | `track`、`gain`、对白和配乐需传 `itemId` |

客户端可用 [编辑样例](../contracts/timeline/edit-v1.json) 校验分割、重排和附属轨道迁移。HTTP 响应的 `hash` 标识时间线快照。正式渲染使用的 Composition Manifest 由后续渲染接入生成。

## 验证

`mvn -f backend/pom.xml test` 默认验证四轨规则和契约样例。指定独立测试库的 `STORYPILOT_IT_JDBC_URL`、`STORYPILOT_IT_DB_USER`、`STORYPILOT_IT_DB_PASSWORD` 后，同一命令还会启动 HTTP 服务，验证鉴权、CSRF、重放、冲突、历史版本以及无有效落库的请求。

启动 Java 并配置网关、FFmpeg 和 Playwright 后，运行 `npm run test:timeline-browser`。脚本用临时 SQLite 和有声素材，在 1440×900 与 1280×720 检查分割、撤销重做、裁切、拖动排序、SRT、保存响应丢失后的重放以及双标签冲突。

`npm run test:timeline-browser` 使用实际 Java 网关、Chromium 和 FFmpeg 验证两个桌面视口。按测试脚本设置浏览器路径和 Playwright 模块。设置 `STORYPILOT_QA_TIMELINE_PERF=1` 可追加 8 镜 60 秒剪辑工程的 50 次操作测量。

### 四轨候选与整套恢复

制作服务与时间线服务均使用本版源码部署。采用候选时，SQLite 的同一事务固定已采用成片、分镜及素材版本，并保存预期的时间线头版本。再次读取四轨时，网关以该头版本为条件在 PostgreSQL 追加剪辑版本；中断后读取可继续完成。另一个标签已经保存新剪辑时保留该剪辑，界面要求核对。历史导出保留自己的四轨清单与三种下载文件。

使用专用、无外部表空间的 PostgreSQL 集群时，可以做联合冷备份。先停制作服务和工作进程、时间线服务及 PostgreSQL，使用数据库服务账号执行。源目录包含 storypilot.sqlite 和 production-media。目标为空目录，物理恢复使用相同 PostgreSQL 大版本及兼容平台。

```sh
node scripts/backup.mjs backup /srv/storypilot/data /backup/storypilot-snapshot /srv/postgresql/data
node scripts/backup.mjs restore /backup/storypilot-snapshot /restore/storypilot
```

恢复后的制作数据在 /restore/storypilot，PostgreSQL 数据目录为 /restore/storypilot/postgresql。先启动恢复的 PostgreSQL，再启动指向它的时间线服务，最后启动指向恢复目录的制作工作台。原来的双目录命令继续支持 SQLite 和媒体备份。

浏览器回归可设置 STORYPILOT_QA_RECOVERY_PARENT 为新建的空临时目录，保留测试数据及 expected.json。对这次测试的制作数据、时间线集群执行上述冷备和恢复，启动指向恢复集群的 Java 服务并设置网关连接参数。用以下命令在独立的测试账号上验证登录、剪辑版本、两个成片的六个导出文件、任务历史与核账记录。

```sh
node scripts/verify-restored-timeline.mjs /tmp/storypilot-qa/expected.json /restore/storypilot
```
