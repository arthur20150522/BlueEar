# BlueEar

BlueEar 让 Windows 接收手机通过蓝牙发送的媒体音频，也可以将 Android 手机的麦克风接入电脑。蓝牙播放与手机麦克风可以独立使用，分别选择设备。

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

### Android 手机伴侣

需要 JDK 17 和 Android SDK Platform 35。将 `JAVA_HOME` 指向 JDK 17，将 `ANDROID_HOME` 指向 Android SDK，或通过 Android Studio 打开 `android/` 并配置 SDK 路径。手机需要 Android 12 或以上版本。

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

### 使用手机麦克风

1. 在 Windows 安装虚拟音频线，例如 VB-CABLE。BlueEar 会向它的播放端写入手机声音，会议或录音软件应选择它的录音端作为麦克风。 [VB-CABLE](https://vb-audio.com/Cable/)
2. 打开 BlueEar，选择 **添加设备 → 手机麦克风**，再选择一种连接方式并生成二维码。
3. 在手机的 BlueEar 伴侣里点 **扫描配对码**。连接后，回到电脑选择该手机和虚拟音频线的播放端，例如 **CABLE Input**，再点 **请求开麦**。
4. 在手机点 **允许开麦**。看到电脑上的输入电平后，在会议或录音软件中选中对应的录音端，例如 **CABLE Output**。任一端均可结束会话。

| 连接方式 | 操作 |
| --- | --- |
| **纯蓝牙** | 先在系统设置完成配对。手机扫 BlueEar 的码后，选择已配对的电脑。 |
| **局域网** | 让两台设备连接到同一个可信的 IPv4 局域网，再扫码。 |
| **Wi‑Fi 直连（实验）** | 打开电脑 Wi‑Fi，关闭 Windows 移动热点，再点 **启动直连并生成二维码**。用 Android 伴侣 0.1.1 或以上版本扫码，授予系统请求的 Wi‑Fi 权限，在系统弹出入网提示时确认。 |

直连模式由 Windows 创建临时 Wi‑Fi Direct 网络，手机伴侣请求加入，并将 BlueEar 的连接绑定到该网络。能否加入取决于网卡、系统和手机环境。鸿蒙卓易通入网仍待实机验证。配对码包含临时凭据，两分钟后过期，请勿公开分享。结束后可在 **设置与诊断 → 停止 Wi‑Fi 直连** 关闭临时网络。

局域网和 Wi‑Fi 直连使用 TCP **39231** 上的 WSS。若 Windows 防火墙阻止连接，请仅在可信网络上允许访问。若地址变化导致重连失败，请重新生成二维码。

### 调整播放输出增益

- **当前 Windows 输出增益** 出现在蓝牙播放页，针对 Windows 当前的默认播放端点。在 **输出设备音效** 页也可为其他端点独立配置。
- 这项功能使用可选的 Equalizer APO。按其 Device Selector 为目标播放端点启用音效，再在 BlueEar 的音效页复制配置块，按页面提示追加到 Equalizer APO 的 `config.txt` 末尾。官方 Equalizer APO 安装程序会修改 Windows 全局音频保护设置。 [Equalizer APO 文档](https://sourceforge.net/p/equalizerapo/wiki/Documentation/)
- 蓝牙播放页的 **高级设置 → 虚拟路径增益** 适用于虚拟音频线中转。将 Windows 默认输出设为兼容的虚拟播放端点，重新开始接收，再在 BlueEar 选择实际的扬声器或耳机。若同时用手机麦克风，给它选择另外一条虚拟音频线。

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
