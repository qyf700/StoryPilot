import { transaction } from "./db.mjs";

const original = `第一章 末班岗
午夜前，实习录音师林遥整理旧档案馆的呼叫台。闭馆广播响起，已经断电的传真机却吐出一张盖了明日日期的回执。纸上写着“零点之前交给林遥”。馆员周闻关掉门灯，告诉她拆迁开始前，任何人都不要打开地下收件柜。

第二章 旧磁带
林遥从柜底找到七年前的一卷磁带。男人用三个间隔很长的敲击声试音，那是她和父亲林岷约定的暗号。回执背面有一枚馆内的签章，印泥还温热。旧交接簿上，每个投递人都要按下自己的手印。

第三章 投递人
落款显影后，林遥认出投递人正是父亲林岷。周闻把清晰的回执展示给值班室的所有人。广播里的女声重复道：“请送件人确认，是否撤回七年前的投递。”林遥低头看见交接簿的最后一栏，待发送的物品竟写着她的名字。`;

export function openSample(db, story, sources) {
  return transaction(db, () => {
    const found = db.prepare("SELECT id FROM projects WHERE is_sample = 1 ORDER BY created_at LIMIT 1").get();
    if (found) return story.project(found.id);
    const project = story.createProject({
      title: "午夜回执", format: "live",
      logline: "旧档案馆即将拆除，实习录音师收到一张来自明天的回执。落款竟是她失踪七年的父亲。"
    }, true);
    const source = sources.add(project.id, { title: "午夜回执 · 原创故事", rights: "original", text: original });
    const parts = sources.listChunks(project.id, source.id, 0, 10).page;
    function add(kind, title, summary, extra = {}) {
      const item = story.add(project.id, { kind, title, summary, ...extra }, "sample");
      return story.approve(project.id, item.id, item.head.id).id;
    }
    const lin = add("character", "林遥", "实习录音师。主动追查失踪父亲的下落。", {
      data: { aliases: ["小遥"], arc: "从独自求证，到决定让他人一起承担真相。" },
      evidence: [{ chunkId: parts[0].id, quote: "实习录音师林遥整理旧档案馆的呼叫台" }]
    });
    const zhou = add("character", "周闻", "旧档案馆馆员。熟悉收发规则，也有需要隐瞒的旧事。", {
      evidence: [{ chunkId: parts[0].id, quote: "馆员周闻关掉门灯" }]
    });
    const father = add("character", "林岷", "林遥的父亲，七年前失踪。", {
      evidence: [{ chunkId: parts[1].id, quote: "那是她和父亲林岷约定的暗号" }]
    });
    add("relationship", "林遥与林岷", "父女。三次敲门是他们约定的暗号。", { data: { from: lin, to: father } });
    const rule = add("world", "地下收件柜", "交接簿记录每个投递人，未经确认的投递可以撤回。", {
      evidence: [{ chunkId: parts[1].id, quote: "每个投递人都要按下自己的手印" }]
    });
    const fact = add("event", "林岷是回执投递人", "回执显影后，投递者身份在值班室公开。", {
      data: { order: 30, visibility: "public" }, dependencies: [father],
      evidence: [{ chunkId: parts[2].id, quote: "落款显影后，林遥认出投递人正是父亲林岷" }]
    });
    const clue = add("thread", "三个敲击声", "第二集埋下旧磁带暗号，第三集用它推动认领。", {
      data: { stage: "planted" }, dependencies: [lin, father]
    });
    const adaptation = add("adaptation", "先见回执，再揭晓投递人", "以林遥的视角推进。把规则藏在馆员的行为和收发线索里。", {
      dependencies: [lin, rule]
    });

    const one = add("episode", "一张来自明天的回执", "林遥在闭馆夜收到要求在零点前签收的传真。", {
      data: { duration: 75, hook: "传真机的电源插头一直悬在空中。" }, dependencies: [adaptation]
    });
    add("scene", "呼叫台的杂音", "闭馆广播报出已经过去的时间。", {
      parentId: one, data: { location: "档案馆 · 呼叫台" }, dependencies: [lin, zhou],
      body: "【内景 · 夜】林遥推高监听音量，听见纸刮过金属的声音。\n周闻：下班了，把门边那盏灯留着。\n林遥抬头。传真机亮了一秒。"
    });
    add("scene", "提前一天抵达", "回执的日期比现在晚一天。", {
      parentId: one, data: { location: "档案馆 · 呼叫台" }, dependencies: [lin],
      body: "【特写】回执盖着明日的日期。林遥翻过机器，发现插头悬在空中。\n林遥：那是谁按了发送？\n墙上钟声响起，字幕切黑。"
    });

    const two = add("episode", "三个敲击声", "林遥用旧录音查找投递人的线索。", {
      data: { duration: 80, hook: "磁带上响起父女约定的三次敲击。" }, dependencies: [adaptation, clue]
    });
    add("scene", "地下收件柜", "交接簿给出一条可查的投递规则。", {
      parentId: two, data: { location: "档案馆 · 地下室" }, dependencies: [lin, rule],
      body: "【内景 · 夜】林遥打开柜门。一本交接簿滑落，末页是一列深浅不同的手印。\n周闻：先看手印。光有名字，谁都能冒领。"
    });
    add("scene", "七年前的试音", "三次敲击让林遥意识到回执与父亲有关。", {
      parentId: two, data: { location: "档案馆 · 录音桌" }, dependencies: [clue],
      body: "【音响】三声不规则的敲击。\n林遥按下暂停，抬手在桌沿敲出一模一样的节奏。\n林遥：爸？"
    });

    const three = add("episode", "请确认撤回", "明确投递人身份后，系统要求撤回上一笔投递。", {
      data: { duration: 85, hook: "林遥的名字出现在物品栏。" }, dependencies: [adaptation]
    });
    const line = "林岷就是投递人，我认得他的落款。";
    const reveal = add("scene", "值班室认领", "周闻向值班人员公开落款。", {
      parentId: three, data: { location: "档案馆 · 值班室", claims: [{ speakerId: zhou, eventId: fact, line }] },
      body: "【内景 · 夜】回执的落款慢慢显影。周闻把纸摊在值班桌上。\n周闻：" + line + "\n林遥望向天花板里亮起的广播灯。"
    });
    add("scene", "物品栏", "广播要求撤回旧投递，林遥看见自己的名字。", {
      parentId: three, data: { location: "档案馆 · 值班室" }, dependencies: [reveal, lin, rule],
      body: "【广播】请确认，是否撤回七年前的投递。\n林遥把交接簿翻到最后一栏。镜头沿着红线向右移动，最后停在「林遥」。"
    });
    return project;
  });
}
