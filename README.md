# FreePlayer

本地音乐播放器：macOS 原生 App + Windows 原生宿主 + iPad/iPhone 兼容层。没有登录、没有账号、没有遥测，你的音乐文件留在你自己的设备上。

- macOS 13+（Apple Silicon，M-系列芯片）
- Windows 10/11（amd64 / ARM64 双架构发布；ARM64 只交叉编译，给 Windows on ARM 用；需要 WebView2 Runtime，Windows 11 自带）
- iPadOS 17+（iPad）
- iOS 17+（iPhone，独立 target，源码复用 iPad 平台层）
- 默认完全离线。只有手动打开 "Auto-Fetch Lyrics & Covers" 并且启用对应内置插件后，遇到缺歌词/封面/元数据的歌曲，才会由你自己的机器把曲目标题、艺人、专辑发给 LRCLIB（歌词）、iTunes Search API（封面）、MusicBrainz（元数据/封面）查询。开关默认关闭。字体从写下这句话开始都是离线加载。

## 技术栈

前端 React 19 + Vite；数据/元数据/响度/导入/路径策略/桥接/URL scheme 服务是一个平台中立的 C++ 核心（`core/`，同一份代码编进 macOS、iOS、Windows）。平台宿主只保留 WebView、窗口/托盘、原生对话框、音频会话和 AVFoundation（Apple）/ Media Foundation（Windows）、ImageIO / WIC、URLSession / WinHTTP 这类系统机制；SQLite 用系统库（Windows 构建时自动取 amalgamation），无 Electron、无运行时 npm 依赖，安装包很小（Windows amd64 zip 现在大概 1.2 MB）。

支持格式：MP3、FLAC、WAV、OGG、M4A、AAC、Opus、AIFF。WMA、APE、WavPack、TAK、DTS、AC3、AMR 不在支持范围：WebKit / WebView2(Chromium) 没有这些格式的解码器，导入时会被跳过（而不是导入后无法播放）。

## 源码结构

只有一个实现树：平台中立的 C++ 核心 + 各平台宿主（平台代码只允许出现在 `core/src/platform/`）。

```
web/                Web 层（全部 TypeScript；UI 1:1 沿袭旧设计，DOM/CSS/类名不变）
├── App.tsx main.tsx     应用入口与编排（shell 在 shell/）
├── bridge/ contract/    typed C-ABI 桥客户端 + 60 方法契约/运行时 guard（生产唯一桥实现）
├── domain/ app/         typed backbone：播放/音频图/队列、库/歌单/设置/导入/统计/EQ store
├── shell/ features/     React 外壳与功能视图（原 UI 逐文件 TSX 化）
├── core/ ui/ plugins/   兼容数据门面、设计系统、插件运行时/内建插件
├── utils/ shared/     纯工具函数
└── styles/             设计 token 与样式（原样保留）
core/                    唯一实现树 / 唯一 CMake 入口
├── include/fp/          平台中立公共头 + C ABI（fp/core.h）
├── src/                 平台中立实现：数据库/元数据/响度/导入/路径策略/网络策略/桥注册/URL scheme 服务/诊断
│   └── platform/        平台层（唯一允许 OS 代码的地方）
│       ├── posix.cpp    规范化/软链接/DNS/时间戳（POSIX）
│       ├── win32.cpp    同上（Windows 实现：GetFinalPathNameByHandleW / reparse point / Winsock）
│       ├── apple/       Apple 宿主
│       │   ├── shared/  WebKit 传输、C-ABI 适配、SchemeHandler、HostServices（AVFoundation/ImageIO/URLSession）
│       │   ├── macos/   AppDelegate、窗口、托盘、平台对话框、音频路由
│       │   └── ios/     App 入口、WKWebView 容器、沙盒导入、安全书签
│       └── windows/     Windows 宿主（Win32 + WebView2）
│           ├── app.cpp / main.cpp     进程入口、窗口/托盘/对话框/单实例、登录项
│           ├── webview_window.cpp     一个 Win32 窗口 + 一个 WebView2，注入同一份 fp-shim.js
│           ├── http_server.cpp        127.0.0.1 随机端口 HTTP（dist 资产 + 带 Range 的库内媒体）
│           ├── web_router.cpp         路由到 core 的 asset/media C ABI，不重复路径策略
│           ├── bridge.cpp             window.chrome.webview 传输 + 平台专属方法
│           ├── host_services.cpp      Media Foundation 解码 / WIC 封面 / WinHTTP / 代码页解码
│           └── self_test.cpp          --self-test：不建窗口地验证导入/响度/封面/歌词链路
├── bridge/fp-shim.js    注入的 window.freeplayer（所有宿主共享的唯一一份 JS 契约）
├── tools/devhost/       无头宿主：loopback HTTP + 真 dist + headless Chrome 冒烟
├── tests/               C++ 单测（含平台中立性门禁）
└── CMakeLists.txt       唯一构建入口（fpcore / fp_tests / fp_devhost / macOS App / Windows App）
installer/               Windows MSI（WiX v5）安装包定义，见 `scripts/build-msi.ps1`
```

桥接调用链：渲染层 `window.freeplayer` → 主机传输（WebKit / HTTP / WebView2 / Android）→ **core 的方法注册表优先**（`fp_core_has_method` / `fp_core_invoke`），只有平台专属方法（对话框、托盘、登录项、打开 EQ 窗等）留在宿主。宿主不再知道桥方法清单、URL scheme 的 MIME/Range/库内策略、导航锁定规则或诊断文件格式，这些都从 core 的 C ABI 拿。

构建：

- macOS：`cmake -S core -B build/macos -G Ninja -DCMAKE_BUILD_TYPE=Release && cmake --build build/macos --target FreePlayerShell`，或直接 `pnpm run bundle` 生成 `build/macos/FreePlayer.app`
- Windows：`pnpm run build:windows:amd64`（产物 `build/windows-amd64/FreePlayer.exe` + `web/`）；ARM64 用 `pnpm run build:windows:arm64` 在 amd64 机器上交叉编译，不需要 ARM 机器。CMake 会自动下载 SQLite amalgamation 与 WebView2 NuGet SDK（离线构建用 `-DFP_SQLITE_DIR=...` / `-DFP_WEBVIEW2_DIR=...`）。打包用 `-Package`，默认开 LTO 压体积，不想开就 `-NoLto`。
- iPad / iPhone：XcodeGen（`core/project.yml`，引用同一 core 源码树 + iOS 平台层）
- core 测试：`cmake -S core -B build/core -DFP_SANITIZERS=ON -DFP_BUILD_MACOS_APP=OFF && cmake --build build/core && ./build/core/fp_tests`（Windows 上 `pnpm run test:windows` 会一并跑 core 单测和宿主 `--self-test`）
- 无头冒烟：`pnpm run smoke:headless`
- Web 重写树：`pnpm typecheck:web && pnpm test:web && pnpm build:next`（产物 `dist/`，可配合 `fp_devhost --dist dist` 联调）
- CI：五个并行 job——Web（lint、类型、两套单测、打包）、Core + 无头冒烟（Linux，clang + libc++，含符号链接 TMPDIR 复跑）、Windows（clang：amd64 core 单测 + 宿主自检，ARM64 交叉编译）、macOS 宿主（只编 Swift/WebKit）、iOS（设备包 + 模拟器单测）。Windows runner 会先用 `scripts/setup-llvm.ps1` 装固定版本的 LLVM——镜像自带的 clang 可能比 MSVC STL 要求的老（STL 14.52 要求 Clang ≥ 22）。tag 不再跑 CI：Release 自己带 gate job，一次发版只检查一遍。

## 功能

- **导入音乐库**：自动读取每首歌的 metadata（标题、艺人、专辑、年份、流派、音轨号、比特率、采样率等），按 艺人/专辑 建好目录结构，再复制或软链接进库，模式可以在设置里选。iPad 上为沙盒固定库（`Documents/FreePlayer Library`），只支持复制导入。
- **播放统计**：每次播放记到本地 SQLite（开始/结束时间、播放时长、播放进度）；超过曲目实际时长的会话按曲目时长记录（历史数据在启动时归一化一次）。汇总出总播放时长、播放次数、常听曲目/艺人 Top 20（可按 Plays 或 Play Time 排序）、近 30 天每日统计。数据全在本地，随时可以清库重置。
- **播放列表**：创建、重命名、删除，支持单曲加入、批量加入、拖拽排序。
- **LRC 歌词**：手动关联 .lrc 文件，自动识别编码（UTF-8 失败后依次尝试 GBK、GB18030、GB2312、Shift_JIS、EUC-KR、Big5），中英日韩歌词都不会乱码。
- **封面**：导入时自动提取内嵌封面，存到专辑目录下的 `.covers` 子目录；同一专辑目录的封面在内容变化时会刷新。
- **ReplayGain**：读取内嵌的 ReplayGain 标签（MP3 的 ID3 TXXX、FLAC 的 Vorbis comment 中的 `REPLAYGAIN_TRACK_GAIN/PEAK`），播放时自动调整音量；M4A/OGG 暂未解析（见"已知限制"）。
- **动态音量（响度归一化）**：设置里开启后，原生层解码每首歌（Apple 用 AVFoundation、Windows 用 Media Foundation），计算 BS.1770 综合响度（LUFS）与采样峰值，把结果记到 `tracks` 行；播放时自动用 `目标响度 − 实测响度` 调整增益，并按峰值上限（−1 dBFS）防止削波。目标可设 −30 到 −6 LUFS，默认 −18 LUFS（ReplayGain 2.0 参考）。曲线标定与 pyloudnorm 一致；没有测量结果或功能关闭时，仍回退到文件自带的 ReplayGain 标签。开启后旧曲库会在后台逐批补测，新导入的曲目导入完成后自动补测，设置页显示进度，也可以手动 "Analyze now" 重试解码失败的曲目。
- **音频输出中断恢复**：系统音频被其他 App 占用、通话/Siri 打断、输出设备切换或休眠唤醒后，WebKit 可能让 `<audio>` 继续"播放"但 AudioContext 不再出声。现在监听 `statechange`，把 Safari 的 `interrupted` 状态按 suspended 处理并重试 `resume()`；同时用元素时钟和 AudioContext 时钟做看门狗，发现"元素在走、上下文时钟冻住"时重建 AudioContext 和 `<audio>` 元素（`MediaElementAudioSourceNode` 每个元素只能创建一次，所以必须换元素），保留播放位置与播放状态。macOS 侧用 CoreAudio 监听默认输出设备变化和独占访问（hog mode）的释放，iOS 侧监听 AVAudioSession 中断结束与路由变化，主动让页面在新的输出设备上重建音频链路；macOS 休眠唤醒也会主动触发。Windows 由 Chromium/WebView2 自己处理输出设备切换，页面侧看门狗同样生效。
- **全局媒体键**：播放/暂停、上一首、下一首，窗口在后台也能响应。iPad/iPhone 上会把正在播放的信息同步到控制中心（锁屏/控制中心的按钮接线见"已知限制"）。
- **Windows 宿主**：Win32 窗口 + WebView2，UI 和 macOS 共用同一份 web bundle；本地 loopback HTTP 同时服务 `dist/` 和带 Range 的库内音频（`<audio>` 能拖进度），桥走 `window.chrome.webview`。带托盘菜单（显示/隐藏、播放控制、退出）、关闭到托盘、全局媒体键、原生文件夹/文件选择器、登录项、独立 EQ 窗口和单实例；窗口是无边框的，标题栏区域自绘（右上角自绘最小化/最大化/关闭，顶部和侧栏都能拖动，双击最大化，右键出系统菜单），标题栏拖动和贴屏行为走系统原生逻辑；深色模式自动跟随。
- **波形可视化**：播放时实时画波形（Web Audio Analyser），自带频谱图。
- **均衡器**：10 段（31Hz~16kHz），内置几个预设，独立小窗调节，设置全局持久化。
- **沉浸模式**：全屏无干扰播放界面。
- 浅色内容区 + 深色侧栏/沉浸面板，标题栏隐藏（Windows 同样没有系统标题栏，窗口按钮由页面自绘），界面字体只用本机已装字体（设置里可以选等宽字体）。

## 已知限制

- 支持格式以 WebKit / WebView2(Chromium) 的解码能力为准（MP3/FLAC/WAV/OGG/M4A/AAC/Opus/AIFF）；WMA/APE/WavPack/TAK/DTS/AC3/AMR 会被导入扫描跳过。ReplayGain 只解析 MP3（ID3 TXXX）与 FLAC（Vorbis comment）里的标签；M4A 的 freeform atom、OGG 容器不做解析，这些格式的曲目增益按 0 处理。
- 动态音量的测量走系统解码器：macOS 上 AVFoundation、Windows 上 Media Foundation。它们不认识的容器（多数 macOS 版本上的 OGG Vorbis/Opus；Windows 上未安装 Web Media Extensions 时的 OGG/Opus）会被标记为测量失败并跳过，这些曲目继续使用 ReplayGain 标签（没有标签就按 0 dB）。单曲测量上限为 1 小时；超过部分不参与计算。测量结果与文件大小绑定：同一路径的文件被替换后，旧测量作废并在后台重测。
- iPad/iPhone 只写 Now Playing 信息，锁屏/控制中心/耳机键的播放控制尚未注册（`MPRemoteCommandCenter` 只在 macOS 侧接）。
- Windows 宿主需要 Microsoft Edge WebView2 Runtime（Windows 11 自带，Windows 10 需要安装）；媒体键通过全局热键注册，被其他程序占用时对应按键不会触发；ARM64 包只能在 Windows on ARM 上运行（amd64 Windows 不能执行 ARM64）。
- Windows 上 `pnpm run dev`（Vite 开发服务器 + 原生外壳热加载）仍是 macOS 专用流程；Windows 开发用 `pnpm build` + `pnpm run build:windows:amd64` 构建并运行 `build/windows-amd64/FreePlayer.exe`。
- Windows 发布工具链是上游 clang 驱动（`clang --target=...-windows-msvc` + lld，不是 clang-cl），和 macOS/iOS/Linux 共用一个编译器前端：396 个 core 单测和宿主自检全过，ARM64 同样交叉编译，`-Oz` + LTO 下 exe 比 MSVC 小约 21%（amd64 1.47 MB vs 1.87 MB，MSI 802 KB vs 1,003 KB）。clang 仍需要 MSVC 的 CRT 和 Windows SDK 头文件/库，所以 Visual Studio Build Tools 不能删，只是不再调用 `cl.exe`；`-Toolchain msvc` 可以回退。
- Windows 的自绘标题栏是页面里的按钮，不是原生 caption 控件，所以 Win11 里把鼠标悬停在最大化按钮上不会弹出贴靠布局浮层（点最大化/双击标题栏/拖到屏幕边缘都正常）；要好用贴靠直接用系统的 Win+方向键或拖到边缘。

## 插件

内置 MusicBrainz 插件可以补全曲目元数据（标题/艺人/专辑/流派/年份/音轨号）和封面（Cover Art Archive）。

内置 **Extended Stats** 插件（默认关闭，需授予 `stats:read`）在 Statistics 页增加分页的完整 Top 列表和数据库浏览器：可按行搜索、点列排序，并浏览 Play History / Tracks / Playlists；查询走白名单视图，不执行任意 SQL。

用之前先看版权与数据许可：

- 请使用**自己的** API 凭证。MusicBrainz 公共 API 不需要 key；自建实例或更高级的用法自己申请/配置，不要共用别人的凭证。
- MusicBrainz **核心数据是 CC0**；**标签/流派等补充数据是 CC BY-NC-SA 3.0**，需要署名 MusicBrainz，且不能商用。
- **Cover Art Archive 的封面**由社区为存档目的贡献，权利仍归艺人/厂牌，官方按 "use at your own risk" 提供；应用只把它下载到你的本地曲库显示，**不要商用分发**。商用请与 MetaBrainz/权利方另行约定。
- LRCLIB 的歌词由用户贡献，版权归各自权利人；应用只在本地保存用于歌词显示，不再分发。
- 默认完全离线，Auto-Fetch 相关开关默认关闭。各数据源的完整说明见 [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt)。

## 数据库

| 表 | 内容 |
| --- | --- |
| `tracks` | 曲目信息（标题、艺人、专辑、时长、路径、格式、比特率、ReplayGain、实测响度/峰值等） |
| `play_history` | 播放记录（曲目 ID、开始/结束时间、时长、播放比例） |
| `playlists` | 播放列表 |
| `playlist_tracks` | 播放列表内的曲目（含排序位置） |
| `settings` | 键值对设置 |

## 安装与开发

```sh
git clone https://github.com/zprolab/FreePlayer
cd FreePlayer
pnpm install
pnpm run install:app  # 可选（macOS）：构建并安装到 /Applications
pnpm run dev          # 可选（macOS）：起 Vite 开发服务器并编译运行原生外壳
```

Windows 开发需要 LLVM/clang（`winget install LLVM.LLVM`）、Visual Studio 2022/2026 的 C++ 桌面工作负载（只为 MSVC CRT / Windows SDK 的头文件与库，以及 `rc.exe`）、CMake/Ninja、Node 20+ 与 pnpm 11；
CMake 会自动取 SQLite amalgamation 和 WebView2 SDK，不需要单独装原生依赖：

```powershell
pnpm install
pnpm build                          # → dist/
pnpm run build:windows:amd64        # → build/windows-amd64/FreePlayer.exe
.\build\windows-amd64\FreePlayer.exe  # WebView2 Runtime 由系统提供
```

`scripts/build-windows.ps1` 的 `-Test` 会跑 core 单测与宿主自检，`-Package` 会输出 `build/release/` 下的 zip，并默认开 LTO（`-NoLto` 关掉）。ARM64 交叉编译用 `-Arch arm64`（不需要 ARM 机器，但只能在 Windows on ARM 上跑）。默认用上游 clang 编（`clang --target=...-windows-msvc` + lld，一个前端打通三平台）；想用 MSVC 加 `-Toolchain msvc`，MSI 打包同理：`pwsh scripts/build-windows.ps1 -Arch amd64 -Toolchain msvc`、`pwsh scripts/build-msi.ps1 -Arch amd64 -Toolchain msvc`。

MSI 安装包是 per-user 的（装到 `%LOCALAPPDATA%\Programs\FreePlayer`，不需要管理员权限），不内嵌 WebView2 Runtime。先构建对应架构的宿主，再：

```powershell
pnpm run build:msi            # → build/release/FreePlayer-<version>-win-{amd64,arm64}.msi
pnpm run build:msi:amd64      # 只打 amd64
pnpm run build:msi:arm64      # 只打 ARM64
```

生成 MSI 需要 WiX v5：`dotnet tool install --global wix --version 5.0.2`。首次启动时如果系统没有 WebView2 Runtime，FreePlayer 会弹窗询问，确认后打开微软官方的 WebView2 在线安装程序（约 2 MB，运行时本身是联网下载的）；装完重新打开即可。

MSI 的升级行为：同一个架构的安装包共用 `UpgradeCode`，每次版本升级用递增的 `ProductVersion`，所以用户装过旧版后再双击新版 MSI 会**覆盖升级**（“应用和功能”里始终只有一条），不会并排装两份；同一版本再次安装走修复；装更低版本会被拒绝（不可降级）。

测试与检查：

```sh
pnpm test                 # vitest：音频引擎、均衡器、metadata、播放状态机、插件、UI token 等
pnpm lint                 # eslint（CI 里与 test/build 同为门禁）
bash scripts/test-simulator.sh unit   # iOS 模拟器 XCTest（需要 Xcode）
pnpm run test:windows     # Windows：core 单测 + 宿主 --self-test（导入/响度/封面/歌词）
.\build\windows-amd64\FreePlayer.exe --self-test   # 不建窗口，单跑宿主自检
```

打包：

```sh
pnpm run build        # vite build → dist/
pnpm run bundle       # 打包 FreePlayer.app
pnpm run dist         # build + bundle → zip + dmg，输出到 build/release/
pnpm run build:windows:package  # Windows amd64：构建 + 测试 + zip（默认启用 LTO）
pwsh scripts/build-windows.ps1 -Arch arm64 -SkipWeb -Package  # Windows ARM64
pnpm run build:msi              # Windows MSI：amd64 + arm64（需要 WiX v5）
```

产物命名：`FreePlayer-<version>-mac-arm64-<timestamp>.{zip,dmg}`（macOS）、
`FreePlayer-<version>-win-<amd64|arm64>-<timestamp>.zip`（Windows 便携版；两个架构各一个 zip，内含 `FreePlayer.exe`、`web/` 与许可证文件）、
`FreePlayer-<version>-win-<amd64|arm64>.msi`（Windows 安装版；per-user、不含 WebView2）。
release workflow 会断言两个 Windows 架构的 zip 和 MSI 都在，缺一个直接失败，不会只发一半。

### iPad / iPhone 构建

```sh
pnpm build:ipad:sim      # iPad 模拟器
pnpm build:iphone:sim    # iPhone 模拟器
pnpm build:ipad:device   # iPad 真机（unsigned）
pnpm build:iphone:device # iPhone 真机（unsigned）
```

自定义构建参数（详细 flag 见 `scripts/build-ios.sh` 头部注释）：

```sh
bash scripts/build-ios.sh --iphone --simulator                    # iPhone 模拟器
bash scripts/build-ios.sh --ipad --no-simulator                   # iPad 通用设备 (unsigned)
bash scripts/build-ios.sh --iphone --no-simulator --device XXX --team YYY --ipa  # 签名并打 ipa
```

## 许可证与合规

FreePlayer 是自由软件，许可证为 **GNU GPL v3 或更高版本（GPL-3.0-or-later）**。

- [LICENSE](LICENSE)：完整许可证文本（GPLv3 官方文本未改动，前面是版权行与 "or later" 声明）。
- [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt)：随应用分发的第三方组件——React/React DOM/Scheduler 的 MIT 文本、已安装字体（JetBrains Mono，仅引用不内嵌）的 OFL 说明、Windows 二进制静态链接的 Microsoft WebView2 SDK 的 BSD 3-Clause 文本及其 NOTICE——以及网络数据源（MusicBrainz、Cover Art Archive、LRCLIB、iTunes Search API）的使用边界。
- [SOURCE-DISTRIBUTION.md](SOURCE-DISTRIBUTION.md)：GPLv3 §6 要求的对应源码位置与构建方法；二进制版本号（`<version>` 或 `<version>-<短 hash>`）对应仓库的 tag/commit，依赖由 `pnpm-lock.yaml` 锁定。
- 应用内也可查看：Settings → About → License / Third-Party Notices；首次启动向导会展示许可证全文。
- iOS `.ipa` 是未签名/自行签名的侧载包，**不通过 App Store 分发**（GPLv3 与 App Store 条款不兼容）。
