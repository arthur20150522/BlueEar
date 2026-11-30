# BlueEar

BlueEar 让 Windows 接收手机通过蓝牙发送的媒体音频，也可以将 Android 手机的麦克风接入电脑。两路可以同时开启。手机是否允许媒体播放期间采集麦克风，取决于手机系统及播放应用。

正式版的 Windows 便携 ZIP 和 Android APK 在 GitHub Releases 下载。[下载 BlueEar](https://github.com/arthur20150522/BlueEar/releases/latest)

| 目录 | 内容 |
| --- | --- |
| `desktop/` | Electron 桌面应用与界面 |
| `native/BlueEar.Native/` | Windows 蓝牙、网络和音频桥接 |
| `android/` | Android 手机伴侣 |
| `scripts/` | Windows 构建与本地签名脚本 |
| `docs/` | [配对、传输和音频协议](docs/protocol.md) |

## 从源码构建

在 PowerShell 7 中克隆仓库并进入项目目录。

```powershell
git clone https://github.com/arthur20150522/BlueEar.git
Set-Location BlueEar
```

### Windows 桌面端

需要 Windows 11 x64、PowerShell 7、Node.js 24（含 npm）和 .NET 10 SDK。从仓库根目录运行以下命令，构建原生桥接和桌面应用，再启动开发版。

```powershell
.\scripts\Build-Windows.ps1
npm.cmd --prefix desktop start
```

要生成 Windows x64 安装程序，从仓库根目录运行以下命令。安装程序位于 `desktop/release/`。生成本地测试安装包无需签名密钥。

```powershell
.\scripts\Build-Windows.ps1 -Installer
```

将参数改为 `-Portable` 可生成同架构的便携 ZIP。解压后运行 `BlueEar/BlueEar.exe`。

### Android 手机伴侣

需要 JDK 17 和 Android SDK Platform 35。将 `JAVA_HOME` 指向 JDK 17，将 `ANDROID_HOME` 指向 Android SDK，或通过 Android Studio 打开 `android/` 并配置 SDK 路径。BlueEar 伴侣 0.1.3 的安装要求为 Android 10（API 29）或以上。Android 10 和 11 使用系统的旧版蓝牙权限。录音传输还要求设备支持 48 kHz 单声道录制和 Opus 编码。

从仓库根目录运行以下命令，使用项目自带的 Gradle Wrapper 构建调试版。

```powershell
Set-Location android
.\gradlew.bat :app:assembleDebug --no-daemon --max-workers=1
```

从仓库根目录找到 `android/app/build/outputs/apk/debug/app-debug.apk`，然后将它装到手机。手机蓝牙媒体播放可以直接使用系统配对，手机麦克风才需要安装这个伴侣。

## 使用

### 接收手机蓝牙媒体

1. 在 Windows 蓝牙设置中与手机配对。
2. 打开 BlueEar，在左侧选中手机，点击 **开始接收**。
3. 在手机上将媒体输出切到电脑，再播放音乐或视频。可以在 Windows 声音设置中选择输出耳机或扬声器。

设备页的 **Windows 蓝牙播放** 会列出检测到正在输出声音的 A2DP 会话和输出端点。Windows 报告的音源名称能唯一对应某个蓝牙设备时，设备列表和播放卡也会显示 **正在播放**。伴侣在线状态及开麦状态单独显示。

设备连接后，页面顶部的 **连接详情** 显示正在使用的协议。展开 **更多连接参数** 可查看连接时间、Windows 提供的蓝牙地址，以及接收开始时所用输出端点的共享混音格式。Windows 的 A2DP 接收接口没有公开空口协商编码、码率或链路带宽，这些字段会显示「系统未提供」。

### 使用手机麦克风

1. 在 **设置与诊断 → 虚拟音频线** 检查 VB-CABLE 的播放端和录音端。缺少驱动时，从这里打开官方安装器，选择 **Install Driver**，按官方说明重启 Windows 后重新检测。 [VB-CABLE 手册](https://vb-audio.com/Cable/VBCABLE_ReferenceManual.pdf#page=4)
2. 打开 BlueEar，选择 **添加设备 → 手机麦克风**，再选择一种连接方式并生成二维码。
3. 在手机的 BlueEar 伴侣里点 **扫描配对码**。连接后，回到电脑选择该手机和虚拟音频线的播放端，例如 **CABLE Input**，再点 **请求开麦**。
4. 在手机点 **允许开麦**。看到电脑上的输入电平后，在会议或录音软件中选中对应的录音端，例如 **CABLE Output**。任一端均可结束会话。

要直接听到手机麦克风，在 BlueEar 的麦克风卡片里将 **本机监听** 设为耳机，再请求开麦。监听播放经过 BlueEar 音效处理的信号。只用监听时可关闭虚拟音频输出，无需虚拟音频线。监听默认关闭，退出应用后重新选择。

开麦后，连接详情按约一秒的窗口显示电脑收到的 Opus 码率和包速率。BlueEar 帧吞吐额外计入每包 37 字节的协议头，未包含底层网络开销。往返时延来自手机对心跳消息的应答。

| 连接方式 | 操作 |
| --- | --- |
| **纯蓝牙** | 先在系统设置完成配对。手机扫 BlueEar 的码后，选择已配对的电脑。 |
| **局域网** | 让两台设备连接到同一个可信的 IPv4 局域网，再扫码。 |
| **Wi‑Fi 直连（实验）** | 打开电脑 Wi‑Fi，关闭 Windows 移动热点，在绑定页选 **Wi‑Fi 直连**。桌面端创建临时网络并显示二维码。用手机伴侣扫码，在系统弹出入网提示时确认。 |

直连使用 Windows 的 Wi‑Fi Direct 兼容接入点模式，临时网络可能出现在 WLAN 列表里。手机伴侣通过系统申请加入，只将 BlueEar 的连接绑定到该网络。扫码后可以在手机查看入网或验证失败的原因，电脑会显示是否收到配对请求。配对码有效期为两分钟，含临时凭据。电脑重新创建直连网络后需要重新扫码。结束后可在 **设置与诊断 → 停止 Wi‑Fi 直连** 关闭临时网络。鸿蒙卓易通的系统入网确认和录音仍需实机验证。

要边播边开麦，在正在播放的设备页点 **绑定安卓手机**。扫码成功后点 **完成并关联**，选择 **CABLE Input** 并请求开麦。Windows 默认输出可继续使用耳机或扬声器，会议软件单独选 **CABLE Output**。如需移除基础版 VB-CABLE，先结束使用它的会话，将系统默认设备切回其他端点，再从虚拟音频线面板打开官方安装器，选 **Remove Driver** 并重启。

局域网和 Wi‑Fi 直连使用 TCP **39231** 上的 WSS。若 Windows 防火墙阻止连接，请仅在可信网络上允许访问。若地址变化导致重连失败，请重新生成二维码。

### 调整播放输出增益

- **当前输出设备增益** 针对 Windows 默认播放端点，包括该端点上的其他应用声音。如果在接收蓝牙播放后更换默认输出，请停止并重新接收。在 **输出设备音效** 页也可为其他端点独立配置。
- 这项功能使用可选的 Equalizer APO。在 BlueEar 的音效页打开官方下载或已安装的设备选择器（Device Selector），只为目标播放端点启用音效。再复制页面上的配置块，按提示追加到 Equalizer APO 的 `config.txt` 末尾并重新检测。官方 Equalizer APO 安装程序会修改 Windows 全局音频保护设置。 [Equalizer APO 文档](https://sourceforge.net/p/equalizerapo/wiki/Documentation/)
- 蓝牙播放页的 **高级设置 · 虚拟音频中转** 提供中转增益。将 Windows 默认输出设为兼容的虚拟播放端点，重新开始接收，再在 BlueEar 选择实际的扬声器或耳机。若同时用手机麦克风，给它选择另外一条虚拟音频线。

### 使用内置音效

- 蓝牙播放音效处理播放中转从虚拟端点接收的声音，包括 Windows 送往该端点的其他声音。先选好虚拟输出，再开始接收，选择实际的耳机或扬声器并开启中转。可调节五段 EQ、前级增益、房间混响和耳机空间感。空间感通过立体声展宽和短反射处理双声道信号。
- 手机麦克风音效在手机声音写入虚拟音频线之前独立处理，支持五段 EQ、前级增益和房间混响。会议软件选择对应的录音端即可收到处理后的声音。只用麦克风音效时，Windows 默认输出可保持为耳机或扬声器。
- 两路各自保存设置，混响和空间感默认关闭。两路同时使用时需分配独立的虚拟音频线。基础版 VB-CABLE 的 CABLE Input 和 CABLE In 16ch 属于同一条线。音效在 Windows 端运行，用现有 Android 伴侣即可。

## 本地签名

发布者可从仓库根目录运行 `.\scripts\Initialize-ReleaseSigning.ps1`，生成并复用自己的发布密钥。签名材料统一保存在本地 `signing/`，Git 会忽略该目录。保存的签名密码由 Windows DPAPI 保护。请备份 Android 密钥，后续覆盖安装需要沿用同一签名。

### Windows 签名安装包

```powershell
.\scripts\Set-ReleaseSigningEnvironment.ps1 -Platform Windows
.\scripts\Build-Windows.ps1 -Installer
```

### Android 签名 APK

```powershell
.\scripts\Set-ReleaseSigningEnvironment.ps1 -Platform Android
Set-Location android
.\gradlew.bat :app:assembleRelease --no-daemon --max-workers=1
```

签名 APK 位于 `android/app/build/outputs/apk/release/app-release.apk`。本地构建产物和发布文件由 Git 忽略。

## GitHub Actions 发布

- 普通推送到 `main` 或提交 PR 时，GitHub 会构建 Windows 测试便携包和 Android 调试 APK。打开对应的 Actions 运行记录，在 **Artifacts** 下载测试包。
- 发布时，先更新桌面、桌面锁文件和原生项目的版本号，推送到 `main`，再推送与桌面版本一致的 `vX.Y.Z` 标签。Android APK 仍用自身的应用版本号和版本代码。
- 标签触发 **Signed release**。两个平台通过验签后，工作流上传正式包、Windows 发布者公钥证书和校验清单，核对草稿附件后再公开 Release。发布失败时可在 Actions 中重跑失败任务；若草稿已有附件，重跑会更新它们。已公开的 Release 保留原文件。
- 在 `main` 手动运行 **Signed release** 可检查云端签名流程，验收包位于该次运行的 **Artifacts**。发布私钥由维护者配置在 GitHub 的 `release` 环境 Secrets 中。
