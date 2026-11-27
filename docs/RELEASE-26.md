# 第 26 版部署与创作者验收

## 启动工作台

在新目录解压，使用 Node 24 执行下面的命令。域名替换为指向部署机器的实际域名。初始化工具生成随机密钥，仅在 .env 不存在时写入。已有部署应向现有配置添加独立的 STORYPILOT_TIMELINE_GATEWAY_KEY 和 STORYPILOT_DB_PASSWORD，保留原有账号与数据卷。

```sh
node scripts/init-deployment.mjs studio.example.com
# 在 .env 填写自己的文本、素材生成、配音服务、音色和价格
docker compose up --build -d
docker compose exec app node scripts/invite.mjs create 首位创作者 1 48
```

默认服务为工作台、HTTPS 入口、Java 剪辑服务及 PostgreSQL 17。Java 与制作服务使用同一网络命名空间，通过回环地址通信。登录后「服务状态」展示各依赖配置与时间线连通性。就绪检查会通过经过鉴权的 Java 接口查询 PostgreSQL。首次使用外部模型应先测试小范围试拍。

## 在播放头处理镜头

进入剧集的「四轨剪辑」，在目标镜头暂停，展开右侧「当前镜头制作」。选镜头视频或已绑定的角色、场景等参考图。上传时填写来源与授权，预览并选用版本。页面展示参考图在本集影响的镜头。出现剪辑换版提示时可查看差异、保留原素材或同步新版。单镜重拍需填写预算并重新预检，核对变更和费用后提交，在任务区查看样片。新上传的视频、首帧、配音和配乐都可带来源记录。对外部署的上传 API 要求来源与授权均有效。历史素材以及仅在本地运行的旧客户端未登记时显示为空。成片清单保留已知声明；旧导出保持原样。

「项目管理」可查看影响数量，归档、移入回收站或恢复。该版本采用软删除，数据库和成片文件保留。活动任务与待核对提交可能产生后续结果，界面会提示先处理。归档及回收站中的项目从制作、媒体和下载入口隐藏。恢复后沿用原有项目、剧集和版本号。

## 分布式导演服务

默认配置沿用直接调用模型与本地媒体目录。需要跨语言导演和对象存储时，准备私网 Temporal 服务及命名空间、专用私有 S3 兼容桶，配置表内变量。Temporal 地址使用可信私网连接。桶只向部署身份授予此部署所需的对象读写权限。

| 环境变量 | 用途 |
|---|---|
| STORYPILOT_TEMPORAL_ADDRESS、STORYPILOT_TEMPORAL_NAMESPACE | 私网 gRPC 地址和命名空间，默认命名空间为 default |
| STORYPILOT_S3_BUCKET、STORYPILOT_S3_ENDPOINT、AWS_REGION | 专用桶、兼容服务的端点和区域，使用 AWS 默认端点时可省略端点 |
| AWS_ACCESS_KEY_ID、AWS_SECRET_ACCESS_KEY、AWS_SESSION_TOKEN | 对象存储身份，短期凭证同时提供会话令牌；也可使用运行环境身份 |
| STORYPILOT_AGENT_KEY | Node 调用内部 Java 编排网关的密钥，初始化工具自动设置 |
| STORYPILOT_LLM_BASE_URL、STORYPILOT_LLM_MODEL、STORYPILOT_LLM_API_KEY | Python Worker 使用的实际模型和服务端凭证 |

```sh
docker compose -f compose.yaml -f compose.agent.yaml up --build -d
```

Node 绑定项目上下文、校验模型生成的工具意图。开启扩展配置后，文本和多模态生成走 Java 工作流，Temporal 向 Python 队列分派模型调用。对象存储保存输入和结果，工作流历史只传对象键。导演的一次任务和推理轮次对应稳定请求编号，相同请求重放读取既有结果，复用编号提交不同内容会被拒绝。活动的自动重试上限为一次尝试。项目、付费视频任务及采用事务继续使用原制作服务和 SQLite，Java 时间线使用 PostgreSQL。

媒体归档进程每五分钟读取已提交的素材、成功的成片、字幕和制作包，校验 SHA-256 后写入 S3。在已恢复制作库的独立目录中，使用下列命令恢复缺失媒体。目录挂载必须允许 UID 1000 写入。数据库和历史任务使用原有联合冷备恢复流程。归档用的 S3 桶需要支持条件写入。请为 agent/ 前缀设置符合项目约定的保留期限，涉及未发表剧本、提示词、审片画面及模型响应。

```sh
docker compose -f compose.yaml -f compose.agent.yaml run --rm -v /absolute/restored-project:/restore media-archive python media_archive.py restore /restore
```

## 收集真实结果

1. 选双角色两镜，先预检价格与预算。分别记录角色外观、动作衔接，采用其中一镜。生成整集后，按供应商任务号核对是否复用。已有真实账户、费率和预算时也可运行原有的 smoke:deploy -- --trial-only。
2. 用创意、已有剧本、同项目续集三种起点各做一部 30–60 秒、6–8 镜有声成片。保留各项目的 MP4、SRT、ZIP 和包含任务号或凭据的实际账单。再从成片改一句独立配音台词，查看视频复用数与新增配音数。
3. 在「项目验收」选择成片和镜头。两名审片人分别用固定代号记录首轮、最终版、镜头内时间、五项判断及证据。修改意见时沿用代号，历史记录保留。两人都评过的镜头才计入双人统计。
4. 五名目标创作者各自从统一剧本开始，记录是否独立完成首片与返工、主动操作秒数、等待秒数及卡点。验收目标为至少四人独立完成，主动操作中位数首片不超过 15 分钟、返工不超过 3 分钟。
5. 用同一剧本、参考资产和修改要求，在 StoryPilot 与同题产品各做一次。用同一份素材编号、同一币种登记各平台模型配置、镜头数、可用镜头数、重做数、实付及用时。把实际 Windows/macOS 与 Chrome/Edge 组合和两个规定视口的结果记录于「客户端验收」。
6. 各项目下载验收 JSON。用以下命令汇总，按任务区分已填账单依据和待核对记录，保留逐案明细。

```sh
node scripts/acceptance-summary.mjs project-a.json project-b.json project-c.json
```

## 复测

Node 回归使用 npm test。剪辑与浏览器回归见 backend/README.md。跨语言回归需 Java 21、Maven、Python 3.12、Node 24，使用 Temporal 测试服务器、S3 模拟端点和本地计数模型。

```sh
mvn -f orchestration/pom.xml package
python -m venv /tmp/storypilot-test
/tmp/storypilot-test/bin/pip install -r agent-worker/requirements.txt 'moto[server]==5.1.11'
/tmp/storypilot-test/bin/python scripts/verify-director-worker.py
```
