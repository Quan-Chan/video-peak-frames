---
name: video-peak-frames
description: video-peak-frames（vpf）视频抽帧工具的拉取、安装与使用说明。当任务需要从视频或 GIF/APNG 动图按时间轴抽帧、生成分镜总览或拼图、为多模态模型准备逐帧图片、或按画面变化密度调整抽帧密度时使用。内含仓库拉取与 ffmpeg 获取、三种采样模式、全部参数及其后果、输出规模估算、输出命名与 manifest 结构、常见报错。
license: MIT
---

# video-peak-frames

把视频按时间槽切开，每槽取画面变化最大的一帧，按排版拼成图片，同时写一份 manifest.json。输入是 ffmpeg 能解码的容器（MP4/MKV/MOV/WebM/AVI 等）或 GIF/APNG。

仓库 https://github.com/Quan-Chan/video-peak-frames ，MIT。CLI 名 vpf，Node ≥ 20（见 package.json 的 engines），纯 ESM，无构建步骤。

## 心智模型

1. 时间轴按固定宽度切成槽（"基准槽"）。槽宽由 slots-per-second 或 max-fps 决定。每帧按真实 pts 落槽，槽内没有帧就输出一张空帧，槽位绝不左移压实。
2. 每槽从候选帧里挑"变化量"最大的一帧。变化量 = 解码时先缩放到 --cell，再区域平均降到 320x180 灰度，按 --block-size 分块，块内取平均绝对差，跨块取最大值（0..255）。全局平均差只写进 manifest 做诊断，不参与排序。
3. 选中的帧按 layout 拼图，按 frames-per-sheet 张成一图。

所以输出多少张图由槽密度和每图帧数决定，具体抽到哪一帧由变化量决定。三种模式只是"槽密度怎么定"不同：

| 模式 | 开关 | 槽宽 | 每格对应的时间 | 总帧数 |
| --- | --- | --- | --- | --- |
| 固定网格 | 默认 | 1 / slots-per-second | 恒定 | 由区间、slots-per-second、frames-per-sheet 唯一决定 |
| 自适应 | --adaptive | 1 / max-fps，按 1 秒窗口分配 | 不等，一格是一段连续区间 | 由画面活动度决定，落在 min-fps 与 max-fps 之间 |
| 固定预算 | --budget | 1 / max-fps，按 1 秒窗口分配 | 不等，一格是一段连续区间 | 恒等于 round(budget-fps × 区间秒数) |

选哪一档：要可预测的图数和等宽时间网格，用固定网格；素材疏密不均、想省图，用自适应（默认阈值偏保守，通常要按素材调）；输出规模必须卡死（存储、上下文预算、批量任务），用固定预算，先 --dry-run 确认张数。

## 拉取与安装

    git clone https://github.com/Quan-Chan/video-peak-frames.git
    cd video-peak-frames
    npm ci                     # 或 npm install
    npm run install:ffmpeg     # 把 LGPL 的 ffmpeg/ffprobe 装进 vendor/ffmpeg/
    node bin/cli.mjs --help

- 没有发布到 npm（package.json 里 private: true），只能 clone。想用全局命令就 npm link，否则一律 node bin/cli.mjs。
- 仓库只有源码，约 0.3 MB。node_modules/、vendor/、demo/、输出/、用户提供的内容/ 都在 .gitignore 里，clone 下来没有任何示例素材，README 与 scripts/ 里出现的那些路径只存在于维护者本机。素材要自己准备；往仓库里丢测试视频也不会被 git 跟踪（*.mp4 等在忽略列表）。
- 必须先装依赖：bin/cli.mjs 顶层 import 了 sharp，依赖缺失时连 --help 都报 ERR_MODULE_NOT_FOUND: Cannot find package 'sharp'。
- ffmpeg/ffprobe 解析顺序固定：环境变量 VPF_FFMPEG / VPF_FFPROBE → 系统 PATH → vendor/ffmpeg/。系统上已有可用 ffmpeg 时直接跳过 install:ffmpeg（脚本不检测 PATH，只负责往 vendor/ 装）。
- install:ffmpeg 只内置 win32-x64 与 linux-x64。其它平台（macOS、arm64 等）打印一行提示后正常退出（退出码 0），此时自行安装 ffmpeg 并保证在 PATH 上，或设置上面两个环境变量。脚本用 curl 下载（因此读 http_proxy/https_proxy；Windows 上额外带 --ssl-no-revoke），解压依赖 unzip / tar / Windows 自带的 Expand-Archive，安装完校验 ffmpeg -version 不含 --enable-gpl。VPF_SKIP_FFMPEG_INSTALL=1 可跳过，node scripts/install-ffmpeg.mjs --force 可重装。
- 无网环境：把现成的 ffmpeg、ffprobe 拷进 vendor/ffmpeg/，或让两个环境变量指向可执行文件。项目用 -vsync 0 与 showinfo 取时间戳，ffmpeg 8.x 可用。
- 不跑 install:ffmpeg 也能用：CLI 每次运行前会执行一次 ensureBinaries，两个二进制都不可用时打印 "[vpf] 未找到 ffmpeg/ffprobe，开始获取 LGPL 构建…" 并自动调用安装脚本。安装脚本自己的输出被吞掉，首次下载几十 MB 时看起来像卡住，这是正常现象。
- VPF_FFMPEG / VPF_FFPROBE 只要设置了就必须指向真实存在的可执行文件。指错路径会在模块 import 阶段抛 Error: VPF_FFMPEG 指向的文件不存在：<路径>，连 --help 都跑不起来，而且没有"错误："前缀，是原始 Node 堆栈。--help 本身不需要 ffmpeg 正常工作。
- npm test 跑 node --test tests/*.test.mjs，需要可用的 ffmpeg（测试自己用 lavfi 合成素材，不依赖外部视频，全跑十几秒），是安装是否成功的完整验证。单跑一个用 node --test tests/options.test.mjs。

排查"到底用了哪个 ffmpeg"最省事的一句：

    node -e "import('./src/probe.js').then(m=>console.log(m.ffmpegPath))"

没有现成素材时可以用合成片自检：

    "$FFMPEG" -y -f lavfi -i "testsrc2=size=640x360:rate=30:d=2" -c:v mpeg4 -q:v 2 -pix_fmt yuv420p probe.mp4
    node bin/cli.mjs probe.mp4 -o ./probe-out --quiet

2 秒 × 默认 20 槽/秒 = 40 槽，2x2 每张 4 帧 ⇒ 10 张图，manifest 的 summary 应为 slots: 40、sheets: 10、filledSlots: 40。

## 调用

    node bin/cli.mjs input.mp4 -o out                          # 默认：20 槽/秒，2x2，jpg q90，时间码左上
    node bin/cli.mjs input.mp4 -o out --start 5 --end 10       # 只处理 5-10 秒
    node bin/cli.mjs input.mp4 -o out --adaptive               # 按变化疏密分配
    node bin/cli.mjs input.mp4 -o out --budget --budget-fps 10 # 固定平均帧率
    node bin/cli.mjs input.mp4 -o out --dry-run                # 只算不画，先看规模

输入可以写成位置参数 (-i 也行)。输出目录不存在会自动创建。--help 打印全部参数（中文）。

也能当库用，options 是 CLI 参数的 camelCase 形式，返回值就是 manifest 对象：

    import { run } from './src/pipeline.js';
    const m = await run({
      input, outDir, layout: '2x2', cellWidth: 480, cellHeight: 270,
      slotsPerSecond: 20, framesPerSheet: 4, format: 'jpg', quality: 90,
      gap: 4, annotate: true, stampPos: 'tl', stampDir: 'h-lr',
      noiseFloor: 0, blockPx: 16, dryRun: false, quiet: true,
      // adaptive: true, minFps, maxFps, adaptLow, adaptHigh
      // budget: true, budgetFps, minFps, maxFps, decaySeconds
      // 可选回调与中止：onProgress(事件)、onSheet({ index, file, span, width, height, buffer })、signal(AbortSignal)
    });

错误对象带 code（E_OPTION / E_INPUT / E_FFMPEG / E_BUDGET_INFEASIBLE / E_ABORTED / E_INTERNAL），CLI 仍只打印中文文案。

m.sheets 是 getter，每访问一次就重新读一次磁盘上的 manifest.json 并解析，不是缓存。批量扫参数、或者要直接读槽数据而不解析 CLI 输出时用这个，比反复 spawn 进程干净；循环里多次用就自己取一次存起来。

运行时的进度与汇总（默认模式 94 张图、自适应 21 张图、预算 71 张图各一行，取自一份 18.73 秒、2560x1440、120fps 的 HEVC 录屏）：

    [1/94] PotPlayer64_...__t0.00s-0.20s__q90__2x2__00001.jpg  有效帧 4/4
    完成：94 张图 / 376 个槽，有效帧 375，空帧 1，输出目录 ...
    [1] ...__t0.00s-0.80s__q90__2x2__00001.jpg  有效帧 4/4        # 自适应：进度不带总数
    完成：21 张图 / 82 个区段，平均 4.377 fps，有效帧 82，空帧 0，输出目录 ...
    [预算] 分配完成：281 帧 / 71 张图，平均 15.00 fps（预算 15 fps）
    完成：71 张图 / 281 个区段，平均 15 fps（预算 15 fps），有效帧 281，空帧 0，输出目录 ...

错误统一走 stderr，前缀 错误：，退出码 1；[警告] 也走 stderr。--quiet 只压 stdout，不影响 stderr，所以拿机器可读结果要靠 manifest 而不是 stdout。

几种常见目标的参数组合（都按已验证的行为推出）：

    一张总览图      --layout 8x8 --frames-per-sheet 64 --cell 240x135    # 64 槽（3.2 秒）拼一张
    每槽一张图      --layout 1x1 --frames-per-sheet 1                    # 图片数 = 槽数
    低帧率/动图     --slots-per-second <源帧率>                          # 空帧大幅减少
    规模必须可控    --budget --budget-fps N --dry-run                    # 先看张数再出图

## 参数

### 输入与范围

| 参数 | 默认 | 取值 | 后果 |
| --- | --- | --- | --- |
| -i, --input | 无 | 路径 | 必需。按内容探测格式，扩展名不参与判断 |
| -o, --out | ./frames | 目录 | 图片与 manifest 都写在这。目录不清理 |
| --start | 0 | 秒，≥0 | 只解码该区间。槽 0 的时间原点取区间内第一帧的 pts，不严格等于 --start |
| --end | 片尾 | 秒 | 必须大于 --start。超过片长不报错，多出来的槽全填空帧 |
| --dry-run | 关 | 开关 | 写完整结果存档 manifest.json，不生成图片；sheets[].file 为计划文件名、width/height 与坐标齐全，顶层 imagesWritten=false。只省合成与编码，解码和打分照跑，所以耗时接近全量；预算模式则只解码一遍 |
| --quiet | 关 | 开关 | 什么都不打印，包括最后的汇总行 |

### 采样

| 参数 | 默认 | 取值 | 后果 |
| --- | --- | --- | --- |
| --slots-per-second | 20 | 1-240 | 固定模式的槽密度；自适应模式仅在没给 --max-fps 时作为它的默认值；预算模式完全不读 |
| --adaptive | 关 | 开关 | 按活动度分配帧率，单遍解码 |
| --budget | 关 | 开关 | 固定总帧数，解码两遍。与 --adaptive 互斥 |
| --min-fps | 自适应 2，预算 1 | 1-240 | 每秒帧数下限 |
| --max-fps | 自适应 = slots-per-second，预算 30 | 1-240 | 每秒帧数上限，同时是基准槽密度（候选帧的最小时间粒度） |
| --adapt-low | 1 | ≥0 | 活动度不超过它就给 min-fps |
| --adapt-high | 40 | > adapt-low | 活动度不低于它就给 max-fps |
| --adapt-auto | 关 | 开关 | 只填充未显式指定的 --adapt-low / --adapt-high：按本片有候选窗口活动度的 P10 / P90 定阈；两个都显式指定时静默失效；跨度不足 1 时退回 1 / 40。manifest.params 记 adaptAuto 与 adaptAutoFilled（low/high 数组） |
| --budget-fps | 15 | 1-240，且 min ≤ budget ≤ max | 总帧数 = max(1, round(budget-fps × 区间秒数)) |
| --budget-decay | 3.5 | 0.1-60 秒 | 活动度下降的时间常数，越大掉帧越慢。不改总帧数，只改分布 |
| --noise-floor | 0 | ≥0，无上限 | 槽内最高分不超过它时改选槽内候选序号为偶数的最后一帧（约中段，不是几何中心）。不影响帧数，只影响选哪帧 |
| --block-size | 16 | 2-64 | 分块边长（在 320x180 上算）。默认 16 即 20x12 块；越小越灵敏也越吃噪点 |
| --dense-pack | 关 | 开关 | 在每张图内挑最值得细分的格（按候选与峰值帧的最大块均差排序，名额固定），把一格改成 2x2 子格，最多 4 帧互不相似的帧；图片数、文件名、时间轴不变；默认关闭 |
| --dense-cells | 1 | 1 到排版格子数 | 每张图最多细分几格；3x3 设为 9 时一张图最多 36 帧 |
| --dense-novelty | 0.35 | 0-1 | 子帧相对新鲜度门槛；越小越容易塞满四格 |

### 画布与编码

| 参数 | 默认 | 取值 | 后果 |
| --- | --- | --- | --- |
| --layout | 2x2 | 列x行，格子数 ≤ 64 | 画布宽 = 列×cell宽+(列+1)×gap，高 = 行×cell高+(行+1)×gap。默认值下是 972x552 |
| --frames-per-sheet | 等于格子数 | 1-64 且 ≤ 格子数 | 每图放几帧。小于格子数时多余格填深灰 #2A2E38 |
| --cell | 480x270 | 宽x高，每边 ≥ 16 | 单格像素。注意它同时是解码缩放目标，也就是打分看到的画面分辨率 |
| --gap | 4 | 0-64 | 格子间距，同时决定画布四周留白 |
| --format | jpg | jpg / png / webp（jpeg 是别名） | png/webp 保留动图透明通道；jpg 把透明区域合成到黑底并打印一行警告 |
| --quality | 90 | 1-100 | jpg/webp 是编码质量；png 无损，此值映射成压缩级别 round((100-q)/11)，越大文件越大、编码越快 |

### 时间码

| 参数 | 默认 | 取值 | 后果 |
| --- | --- | --- | --- |
| --annotate / --no-annotate | 开 | 开关 | 时间码文本是 分:秒.毫秒（如 00:09.325），空帧写 EMPTY 00:00.050。关掉后不画文本，空帧的灰色横杠仍保留 |
| --stamp-pos | tl | tl tr bl br c t b l r，或中文 左上/右上/左下/右下/中间/上侧/下侧/左边/右边 | 时间码位置 |
| --stamp-dir | h-lr | h-lr h-rl v-tb v-bt，或中文 从左至右横向/从右至左横向/从上至下竖向/从下至上竖向 | 文字方向。字号约格子的 5%，放不下自动缩到 ≥10px |

## 输出规模怎么算

固定网格（唯一的算法是"补齐"）：槽数先 ceil(区间秒数 × slots-per-second)，再向上补齐到 frames-per-sheet 的整数倍。

    slots   = ceil(ceil(区间 × sps) / perSheet) × perSheet
    图片数  = slots / perSheet
    每格时长 = 1 / sps
    末张图结束时间 = 区间起点 + slots × (1/sps)，可能超出 --end（补出来的槽记 beyond-duration）

例：18.733 秒、sps 20、2x2 ⇒ ceil(374.66)=375 槽 ⇒ 补到 376 ⇒ 94 张图，末张文件名是 t18.60s-18.80s。

自适应：每 1 秒窗口独立决定帧数，总帧数依赖内容，不能预先精确算，只能夹：

    min-fps × 秒数 ≤ 总帧数 ≤ min(max-fps × 秒数, 源帧数, 有帧的基准槽数)
    图片数 = ceil(总帧数 / perSheet)

固定预算：唯一能事先精确算规模的模式。

    总帧数 = max(1, round(budget-fps × 区间秒数))    输出段数恒等于它
    图片数 = ceil(总帧数 / perSheet)                  末张可不满

同一份素材（18.733 秒、2560x1440 120fps HEVC、默认 2x2/480x270/jpg q90）三种模式的实际差异：

| 指标 | 默认 | --adaptive | --budget |
| --- | --- | --- | --- |
| 耗时 | 7.9 s | 8.2 s | 13.2 s |
| 图片数 | 94 | 21 | 71 |
| 单张体积 | 83.4 KB | 79.0 KB | 81.0 KB |
| 总大小 | 8.03 MB | 1.70 MB | 5.89 MB |
| 单张图时间跨度 最小/中位/最大 | 0.2 / 0.2 / 0.2 s | 0.25 / 0.8 / 2 s | 0.035 / 0.22 / 0.5 s |
| summary.emptySlots | 1（补槽） | 0 | 0 |

单张体积几乎只由 cell、layout、quality 决定，与模式无关；总大小 ≈ 图片数 × 单张体积。

## 改参数会怎样

| 改动 | 直接后果 | 连带影响 |
| --- | --- | --- |
| slots-per-second ↑ | 固定模式下槽更短，图片数按比例增 | 单格秒数 ↓；每槽候选变少，超过源帧率后开始出现 no-frame 空帧；解码成本基本不变，合成成本上升 |
| slots-per-second ↓ | 图片数减少，每槽候选变多 | 选峰才有实际余地；时间分辨率下降 |
| frames-per-sheet ↑ | 图片数减少，单张变大 | 超过格子数直接报错；固定模式下因补齐倍数变化，可能顺带改变总槽数 |
| layout ↑ | 画布变大、单张体积变大 | 不改变采样，只改排版 |
| cell ↑ | 单格更清晰、文件更大、耗时上升 | 同时抬高打分输入分辨率，可能让小面积变化从"看不见"变"看得见" |
| cell ↓ | 文件小、速度快 | 小面积变化（按钮、弹窗、血量数字）可能在打分前就被抹掉，选帧结果随之改变 |
| quality ↓ | 文件变小 | jpg 出现块效应；png 反向（值低=压缩更强=更慢） |
| format 改 png | 无损、体积大数倍 | 只有 png/webp 保留动图透明通道 |
| start/end 收窄 | 解码与合成同步变少 | 固定模式图片数线性减少；预算的总帧数按新时长重算 |
| noise-floor ↑ | 低变化槽改选槽中帧，pickedBy 从 peak 变 mid-slot | 帧数、图片数、段时长都不变；一般保持 0 |
| block-size ↓ | 局部小变化更容易被抓到 | 噪点也更容易被当成变化；adaptive/budget 下会连带改变活动度进而改变帧数分配 |
| adaptive 打开 | 变化密集处帧多，静止处帧少 | 图片数不受 slots-per-second 直接控制；单遍解码，帧数通常不高于固定模式 |
| min-fps ↑ | 自适应下限抬高 | 静止段也保底更多帧，整体更接近固定模式 |
| max-fps ↑ | 基准槽变密 | 段边界量化更细，窗口候选变多，总帧数上限变高；自适应窗口像素缓冲同步变大 |
| adapt-low ↑ / adapt-high ↓ | 同样的画面被判得更"活跃" | 总帧数上升；两者间距越小越接近二值判断（全上限或全下限） |
| --adapt-auto | 按本片窗口活动度 P10/P90 自动填默认阈值 | 只填未显式指定的 adapt-low / adapt-high，两个都显式指定时静默失效；开启时先预扫一遍；跨度不足 1 时退回 1 / 40；不改变 min-fps / max-fps 硬边界 |
| budget-fps ↑ | 总帧数精确变多 | 受 min-fps / max-fps 与可达上限夹；越界直接报错 |
| budget-decay ↑ | 变化结束后高帧率维持更久 | 总帧数不变；短视频上过大会把分配抹平成近似均匀 |

活动度的绝对量级跨素材差很远（5 段素材的全片均值约 PotPlayer 3、Shelter 7、CODM 19、CS2 34、Arena 66），但同一素材内部的逐秒起伏同样很大。默认 adapt-low 1 / adapt-high 40 是宽区间，在实测 5 段素材上都能区分忙闲：PotPlayer 从 2.0 拉到 15.0 fps（19 窗中 11 窗贴下限）、Shelter 3.0–19.0 fps（0 窗贴边）、CODM 3.0–20.0 fps（4 窗贴上限）、CS2 3.0–20.0 fps（14/28 窗贴上限）、Arena 10.4–20.0 fps（8/10 窗贴上限）。想判断默认阈值是否被压住，看 --dry-run 存档的 summary.clampedMinWindows / clampedMaxWindows；想按本片分布自动定阈用 --adapt-auto（只填未显式指定的阈值，两个都显式指定时静默失效，开启时多一遍预扫，跨度不足退回 1 / 40）。

需要注意的静默失效：

- 固定模式完全忽略 --min-fps / --max-fps / --budget-fps / --budget-decay / --adapt-low / --adapt-high / --adapt-auto。
- 预算模式完全不读 --slots-per-second。
- 自适应模式下 --slots-per-second 只在没给 --max-fps 时起作用，而 manifest 的 params.slotsPerSecond 记的其实是 max-fps。
- --noise-floor 任何模式下都不改变帧数/图片数/段时长，只改选中哪一帧。
- --budget-decay 不改变预算总帧数，只改窗口之间的分配。

## 输出

目录里是图片 + manifest.json，没有别的。

    <视频名>__t<起>s-<止>s__q<质量>__<排版>__<序号>.<扩展名>
    CS2__t5.00s-5.40s__q90__2x2__00001.jpg

- 视频名 = 输入文件名去扩展名，\ / : * ? " < > | 换成 _，连续空白压成一个空格；空名回退 video。
- 时间取原视频绝对时间轴，两位小数；序号五位，从 00001 起。
- 起止 = 该图第一格的 start 到最后一格的 end。固定模式下每秒张数恒定，自适应/预算下跨度不等，文件名直接给出每张图覆盖的区间。
- 文件名里的时间保留 2 位小数，manifest 的 span 保留 4 位，两者最多差 5 毫秒。
- sheets[].cells 可能少于排版格子数：没被用到的格子不进 manifest。cells[i] 仍然是画布上从左到右、从上到下数的第 i 格。

把拼图拆回单帧时，第 i 格的像素位置：

    left = gap + (i % cols) * (cellW + gap)
    top  = gap + floor(i / cols) * (cellH + gap)

仓库里的 scripts/demo-default-reconstruct.mjs 就是按这个公式拆图再编码成视频的，但它绑定了维护者本机的输出目录结构，只能当参考。

体积的粗略比例，同一段素材换成不同编码设置（jpg q90 为基准 1.00x）：jpg q50 约 0.43x、jpg q100 约 2.24x、webp q90 约 0.58x、png q90 约 1.85x、png q100 约 23x。png 的 quality 越大压缩越弱，所以调高它换来的只是体积暴涨；追求小体积用 webp。

## manifest.json

顶层：tool（固定常量 video-peak-frames）、version（取自 package.json）、schemaVersion（结构版本，当前 1）、imagesWritten（是否生成图片）、output{canvas,gap,cell,layout,cols,rows,layoutCells,cellsPerSheet,maxSubFrames}、input、generatedAt、range{start,end}、fileNamePattern、params、source、summary、sheets。

运行期间目录里会出现 .manifest.json.tmp 与 .manifest-sheets.tmp：sheets 是逐张图流式追加进 spool 的，内存占用不随片长增长，结束时一次性 rename 替换成 manifest.json。中途被打断时临时文件会被清掉，已有的 manifest.json 不会被破坏。

- params：本次实际生效的参数，含 metric: "local-peak"、sample: [320,180]。自适应多 mode: "adaptive"、minFps、maxFps、baseSlotSeconds、windowSeconds、adaptLow、adaptHigh；预算多 mode: "budget"、budgetFps、budgetFrames、windowSeconds、allocator、activityAttackSeconds、activityDecaySeconds、activityTrailingWeights。
- source：width、height、duration（原片总长）、segmentDuration（本次区间）、rFrameRate、avgFrameRate、codec、formatName、frameCount、durationSource（stream / format / packets）、hasAlpha、decodedFrames、ptsFrameCount、ptsSource。
- summary：slots（槽数或区段数）、sheets、filledSlots、emptySlots、emptyReasons{no-frame, beyond-duration}；自适应/预算额外 windows、avgFps。固定模式没有 avgFps，等效平均采样率用 filledSlots / (range.end - range.start) 自己算。
- sheets[]：index、file、span[起,止]（4 位小数）、width、height、cells[]。
- cells[]：slot、rect（在画布上的 [left, top, width, height]）、kind（single 或 quad）、start、end、duration、empty、reason、pts（选中帧在原片时间轴上的秒）、frameIndex（该帧在本次区间内的解码序号，不是全片帧号）、score、globalMAD、candidates（本槽候选帧数）、pickedBy。
  - 自适应与预算在末尾多 window（所属 1 秒窗口序号）与 windowFps（该窗口实际帧率）。
  - kind=quad 时多 subCells[4]，每项有 rect、start、end、pts、score、candidates；未用子格标 unused:true 且 pts 为 null（不是 empty，empty 只表示没有源帧）。summary.frames 记实际帧数，summary.packedCells 记四格化的格数，params 记 densePack / denseCellsPerSheet / denseNoveltyRatio，output.maxSubFrames 为 4。
  - pickedBy 取 peak 或 mid-slot，空帧为 null。
  - score 语义有差别：固定/自适应记的是"槽内最高分"，即使实际选的是 mid-slot 那一帧；预算记的是"实际被选中帧"的分。

读 manifest 时容易误判的四点：

- source.animated 对视频容器恒为 true，只有动图输入时它才有意义。判断动图看 formatName 或 frameCount。
- 空帧原因两种：no-frame 是这一段确实没有源帧，beyond-duration 是槽起点已经越过本次区间终点的尾槽（固定模式补齐到 frames-per-sheet 倍数时最常见）。图上都画成深色底 #14161C 加居中灰横杠，开时间码时角标写 EMPTY <时间码>。
- 首帧没有前驱，score 恒为 0；完全静止的槽同样全 0 分。默认 noise-floor 0 的判定是严格大于，所以这类槽会落到 mid-slot，不要误以为是 bug。同理，score 记的是槽内最高分，可能来自一帧没被选中的帧，拿它做二次筛选会错配。
- 自适应/预算的 windowFps 可能超过 max-fps（区间尾部的不足 1 秒窗口只有一两帧）。

## 坑

- --out 目录不清理。往同一目录跑不同参数，旧图片会留下：同名被覆盖，不同名成为垃圾。每轮换目录或先删。
- 低帧率源上"取变化最大"会退化。candidates 全为 1 说明每个槽只分到一帧，选峰实际是取唯一帧；slots-per-second 高于源帧率还会开始出 no-frame 空帧。想要每槽有多帧候选，只能把 slots-per-second 降到源帧率以下，没有别的开关。
- 变化量是"分块平均绝对差的最大值"，不是全局平均。1% 面积上的剧烈变化能赢过全屏轻微增亮；反过来全屏缓慢渐变得分偏低。静态画面里 score 与 globalMAD 相差几十到几百倍是正常的。
- 预算模式解码两遍：第一遍只记分数不保留像素，第二遍按帧号抓帧拼图。首张图要等第一遍扫完这一段才出。同素材耗时约为默认模式的 1.3-1.7 倍。
- 自适应与预算的 1 秒窗口需要缓存一整窗像素，约 2 × max-fps × cell 宽 × 高 × 3 字节，上限 256MB，超过直接报错。--max-fps 240 配 --cell 960x540 需要约 712MB，会失败。
- 预算模式下静止窗口的权重是 0，只能拿取下限。预算给得比"静止窗口下限 + 活动窗口上限"还多时，报的不是"超过可达上限"，而是"预算分配失败：整数取整后仍有余量"。把 --budget-fps 调低即可。
- --start 超过片长时三种模式行为不一致：固定模式出 1 张全空图、自适应出 0 张图、预算报"截取区间为空，无法抽帧"。--end 超过片长则一律不报错，只是多出一批空帧（1 秒素材给 --end 3 会得到大量空帧，因为区间被当成 3 秒）。
- 负数参数必须写成 --start=-1 这种等号形式。写成 --start -1 会被参数解析当成选项歧义，给出的报错里没有有用线索。
- 单帧 PNG / GIF / APNG / WebP 会被拒绝（输入只有 1 帧，不是视频或动图）。但单帧 JPG 不会被拒：mjpeg 被当成 0.04 秒的视频处理，输出 1 张图，里面 1 格有效、其余是 beyond-duration 空帧。要自己判断静态图，看 source.codec 和帧数，别指望它报错。动画 WebP 需要 ffmpeg 支持 ANIM/ANMF，不支持时明确报错，先转 GIF/APNG。
- 动图帧率通常远低于 20，默认参数会大面积输出空帧；预算模式下 --budget-fps 超过源能提供的帧数会报错并给出可达上限。
- 时间码字体是打包进来的 Roboto Mono，不读系统字体；中文路径与含空格路径实测可用。
- 同输入同参数两次运行的图片 SHA256 一致，结果可复现，只有 manifest 的 generatedAt 会变。
- 耗时基本跟着解码帧数走。2560x1440 120fps HEVC 的 18.7 秒全片：默认 7.9 秒、自适应 8.2 秒、预算 13.2 秒；320x180 10fps 的 1 秒片段约 0.7 秒。AV1 明显更慢。先用 --dry-run 估规模再全量跑。

## 报错对照

参数校验类（CLI 层，报错发生在创建输出目录之前，不会留下空目录）：

| 报错原文 | 触发条件 |
| --- | --- |
| --end 必须大于 --start | 区间写反或相等 |
| --adaptive 与 --budget 不能同时使用 | 两种模式同时开 |
| 排版 2x2（2 列 × 2 行）只有 4 格，容纳不下 --frames-per-sheet 5 张图片。请换更大的排版（如 5x1），或降低每图帧数 | frames-per-sheet 超过格子数，报错里会给出建议排版 |
| 排版应写成 列x行，例如 2x2 / 2x1 / 1x1 / 3x2，收到：3 | --layout 格式错 |
| 排版格子数 81 过大，最多 64 格 | --layout 乘积超过 64 |
| --cell 格式应为 WxH，收到：480 / --cell 单格尺寸不能小于 16 | --cell 格式错或过小 |
| --format 只能是 jpg / png / webp，收到：gif | --format 取值错 |
| --slots-per-second 应为 1-240 的整数 / --block-size 应为 2-64 的整数 / --quality 应为 1-100 的整数 / --gap 应为 0-64 的整数 / --frames-per-sheet 应为 1-64 的整数 / --budget-fps 应为 1-240 的整数 | 整数参数的取值域 |
| --min-fps 不能大于 --max-fps / --budget-fps 不能小于 --min-fps / --budget-fps 不能大于 --max-fps | 帧率关系不满足 min ≤ budget ≤ max |
| --adapt-low 必须小于 --adapt-high / --budget-decay 应为 0.1-60 之间的秒数 | 自适应阈值或衰减常数越界 |
| --noise-floor 必须是非负数字 / --start 必须是非负数字 | 负数参数（必须写成 --参数=-1，否则先撞 Option '--start' argument is ambiguous.） |
| --stamp-pos 的取值 xx 不认识，可选：左上 / 右上 / ... | 位置或方向的取值错，报错里列出全部别名 |

运行期错误：

| 报错原文 | 原因 | 处理 |
| --- | --- | --- |
| 自适应模式需要缓存约 712MB 的窗口帧缓冲（--max-fps 240、单格 960x540），超过 256MB 上限。请调小 --max-fps 或 --cell | 窗口像素缓冲超限 | 调小 max-fps 或 cell |
| 预算 15 帧超过可达上限 10 帧（平均 10.00 fps）。请降低 --budget-fps、提高 --max-fps 或缩短截取区间 | 低帧率源或动图提供不了这么多帧 | 调低 budget-fps |
| 预算分配失败：整数取整后仍有余量 | 静止窗口权重为 0 拿不到帧，预算超过实际可达 | 调低 budget-fps |
| 截取区间为空，无法抽帧 | 预算模式下区间长度为 0 | 改 start/end |
| 输入文件中没有找到视频流 / 输入只有 1 帧，不是视频或动图；请提供包含多帧的视频、GIF 或 APNG / 无法确定输入时长；若这是动图，请确认文件完整 | 输入不是可解码的多帧媒体 | 换输入 |
| ffmpeg/ffprobe 仍不可用。可运行 npm run install:ffmpeg，或设置 VPF_FFMPEG 与 VPF_FFPROBE | 找不到二进制 | 按提示装 |
| Command failed: ... ffprobe ... No such file or directory | 输入文件不存在，报错里是 ffprobe 原文 | 检查路径 |

排查顺序：先用那句 node -e 确认 ffmpeg 从哪来，再 --dry-run 看 summary 是否符合预期，最后才全量出图。
