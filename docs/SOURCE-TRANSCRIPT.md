# 原片对白识别

在镜头工作台选用一个有原声的视频后，点「字幕与对白搜索」→「识别原片对白」。识别完成后，可把转写稿载入表单，修改文字和原片时码，再保存字幕。搜索框支持按文字找出多个时间点，点结果会跳到对应原片位置。保存后，「从原片做粗剪特写」也能按这句对白的结束时间定位。

识别在部署 StoryPilot 的服务器上运行。准备 [whisper.cpp CLI](https://github.com/ggml-org/whisper.cpp) 和已下载的多语言权重，确保运行 StoryPilot 的用户有权读取并执行它们。容器部署时将可执行程序、动态库和权重挂载到容器可访问的路径。在 `.env` 配置以下选项，再重启 StoryPilot。

```dotenv
STORYPILOT_WHISPER_BIN=/opt/whisper/bin/whisper-cli
STORYPILOT_WHISPER_MODEL=/opt/whisper/models/ggml-base.bin
STORYPILOT_WHISPER_LANGUAGE=auto
```

FFmpeg 将已选原片的首条音轨转为 16 kHz 单声道。任务会在本机生成 SRT，保留原片时码。运行时无需模型 API Key。已有字幕继续支持手动编辑和搜索。识别时退出对话框，回到同一版本即可继续查看任务。剧集或视频版本变更时，重新开启字幕窗口核对。多次关闭、重开或点击不会重复排队同一版本的识别任务。

运行 `node --test test/source-transcript.test.mjs` 可复测导入、真实 FFmpeg 解码、SRT 时码、手动保存、对白定位与版本冲突。测试使用可确定的本地识别输出，核对输入给识别程序的 WAV；识别准确率随实际模型、语言和原片变化。设置 `STORYPILOT_QA_STUDIO_BROWSER=1` 可额外复测窗口内的字幕搜索和跳转。
