# 第 28 版上线配置与验收

## 生成服务

生产配置按实际账号填写。文本与画面审查沿用兼容 Chat Completions 的模型，支持图像输入时开启 STORYPILOT_LLM_VISION。图片沿用已部署的 ComfyUI 参考图及首帧工作流，或现有媒体网关。视频使用已有 Seedance 适配或视频工作流。可在「服务状态」查看各步骤是否已配置，随后用真实两镜试拍验证账号权限、音色和实际回片。

使用兼容 OpenAI Audio Speech 的服务时，在 .env 设置以下变量，重建应用配置。服务应接受 POST /audio/speech 并返回音频字节。音色 ID 应来自所选模型，角色面板需选定音色。

```dotenv
STORYPILOT_TTS_BASE_URL=https://api.openai.com/v1
STORYPILOT_TTS_MODEL=gpt-4o-mini-tts
STORYPILOT_TTS_API_KEY=
STORYPILOT_VOICE_PRESETS='[{"id":"alloy","label":"旁白 · AI 合成"}]'
```

新配音任务优先选已配置的直连服务。旧网关任务沿用原协议。直连回包先写入制作库，素材入库后清理临时音频。每次请求优先保留供应商 x-request-id；没有回执时以 local: 开头的编号仅供本地关联。已发送但未取得音频的请求沿用「受理待核对」流程。每句估价使用 STORYPILOT_SPEECH_LINE_PRICE，实际支付以账单为准。

参考文档：[OpenAI 语音合成](https://developers.openai.com/api/docs/guides/text-to-speech)。

## 费用核对

打开「四轨剪辑 → 导出 → 项目制作与返工费用 → 逐次媒体费用」。参考图、首帧、视频和逐句配音分别记录，每次重新提交单列。用回执查找实付，再填币种、金额和凭据；确认后重复记录相同值是幂等的。项目按币种分别累计实付。旧任务汇总账单单列展示，首次迁移时逐笔核对，以免重复累计。文本导演的 token 消耗另从模型服务账单核对。

项目核账预算按币种设置。每次媒体提交前，后台在同一个 SQLite 写事务中计算本币实付、未核调用的预估占用和新调用报价。预计超限或存在无法计价的未核调用时，该步停止，任务卡显示原因。核账或上调预算后按正常流程确认重试。估价与供应商最终扣费可能有差异；金额按最小货币单位登记，未核占用向上取整。历史任务保留尝试次数和已知回执；历史汇总款不会自动分摊。

## 定时备份与故障通知

适用于采用默认 Compose 数据卷的 Linux 单机部署。宿主需有 systemd、Docker Compose v2、Bash、flock、logger 和 Python 3。定时任务调用同一套 Compose 配置。联合冷备会短时停止当时运行的本项目服务，包括代理，恢复后再对外提供服务。选择创作者不使用的维护时段。备份目录放在单独磁盘或挂载的备份存储上，目录只向运维开放。

将程序放在 /opt/storypilot，或将 ops/storypilot-ops@.service 的两处路径改为实际位置。在 /etc/storypilot-ops.env 按实际设置以下内容，并以 0600 保存。

```dotenv
STORYPILOT_BACKUP_DIR=/srv/backups/storypilot
STORYPILOT_BACKUP_MAX_AGE_SEC=108000
STORYPILOT_COMPOSE_FILES=compose.yaml
# 启用导演扩展时填写 compose.yaml:compose.agent.yaml
# STORYPILOT_OPS_WEBHOOK=https://通知服务/已授权的接收地址
```

从项目目录安装单元并执行首次备份。下列命令在部署宿主运行，会触发一次真实停机冷备。备份默认在主机当地时间 03:15，每五分钟检查工作台健康、长时间运行或受理未知的任务及备份时效。运维通知接收端使用 HTTPS，接受 POST JSON 的 text 字段。失败记录进入系统日志和本地待发送队列，配置接收端后重试。需要调整任务超时阈值时，在应用 .env 设置 STORYPILOT_TASK_ALERT_MINUTES，默认 60。备份快照按时间保留，宿主管理容量及保留时长。

```sh
sudo install -m 0644 ops/*.service ops/*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start storypilot-ops@backup.service
sudo systemctl enable --now storypilot-backup.timer storypilot-monitor.timer
sudo journalctl -u storypilot-ops@backup.service -u storypilot-ops@monitor.service
```

恢复步骤见 backend/README.md。宿主以 root 创建的快照在恢复至新目录后，分别将制作数据交给应用用户、PGDATA 交给原 PostgreSQL 容器的数据库用户，保持 PostgreSQL 数据目录权限为 0700。恢复目标使用空目录和相同 PostgreSQL 大版本。恢复后核对两版历史成片、时间线与账单。

## 账号与剪辑

管理员核实人员身份后可生成一次性恢复码，由原邀请渠道私下交付本人。用户在登录页选择「忘记密码」，填入用户名、新密码和恢复码。恢复码有效 30 分钟，签发新码会替换旧码；重设密码使所有旧会话失效。停用保留已有项目，再启用后需重新登录。

```sh
docker compose exec app node scripts/account.mjs recover 用户名
docker compose exec app node scripts/account.mjs disable 用户名
docker compose exec app node scripts/account.mjs enable 用户名
```

四轨左栏「剧本」可保存新稿，「分镜」可逐句改对白，「角色场景」可改角色、道具和场景说明。编辑使用打开表单时的剧集版本。其他窗口已改动时先核对版本。保存剧本后沿用原工作流复核分镜；要生成新音频或画面时单独预检范围及费用。

## 本地复测

```sh
npm test
STORYPILOT_QA_DIRECT_SPEECH=1 npm test
PG_BINDIR=/path/to/postgresql/bin bash scripts/verify-ops.sh
```

第二条命令将整集制作回归中的配音改接模拟 Audio Speech 端点，返回实际编码的 MP3，并核对两版成片和逐次回执。第三条命令使用 Bash、Python 3、OpenSSL、PostgreSQL 工具和普通系统用户运行，在临时目录演练备份、恢复、故障告警和本机 HTTPS 通知；Compose 停启使用替身。四轨两个视口及 Java 联调按 backend/README.md 复测。

## 实地验收

按 RELEASE-26.md 完成真实双镜对照、三部成片、双人审片、五位创作者试用、客户端组合和竞品同题。第 28 版的本地回归使用模拟模型响应，实际 FFmpeg、Chromium 和 PostgreSQL。正式部署后，还需在维护窗口验证冷备停启及告警确实送达指定接收人。
