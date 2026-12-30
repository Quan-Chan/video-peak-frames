# video-peak-frames

视频抽帧工具。把视频按固定长度的时间槽切分，每个时间槽取变化量最大的一帧，拼成图片输出。另有两种按画面变化分配帧率的采样模式：自适应采样与固定预算采样。

## 功能

- 输入由 ffmpeg 按内容探测：视频容器（MP4/MKV/MOV/WebM/AVI 等）与 GIF/APNG 动图都可直接作为输入
- 时间槽按帧的真实时间戳归属。槽内没有源帧时输出空帧，空帧占一个格子，其余帧的位置不变
- 变化量取局部峰值，局部变化与全局变化同等计入
- 自适应采样：画面变化多的片段多抽帧、变化少的片段少抽帧，帧率限定在上下限之间，每段连续覆盖时间轴
- 固定预算采样：给定平均帧率预算，先完整扫描再按变化幅度平滑分配，总帧数固定、图片数量确定
- 格内密集打包（可选）：在一格的面积预算内对变化密集的区间再细分，一格最多放 4 张互不相似的帧，图片数与排版不变
- 时间范围、每秒槽数、图片格式与质量、排版、每张图的帧数可调
- 图片内合成时间码，合成位置与文字方向可选
- 文件名包含视频名、时间区间、图片质量与排版
- 每张图在其帧确定后立即合成并释放帧缓冲，manifest 逐条流式写入，内存占用不随视频时长增长
- 输出 `manifest.json`，记录每个槽的时间戳、得分、候选帧数与选中依据

## 算法

### 时间槽

时间段按槽宽切分为连续的槽。槽宽为 `--slots-per-second` 的倒数，默认每秒 20 槽，即每槽 50 毫秒。
槽 i 覆盖 `[i / n, (i + 1) / n)` 秒，n 为每秒槽数。每帧按时间戳归入所属槽。
每秒帧数少于槽数时存在没有帧的槽，这些槽输出空帧。

### 变化量

相邻两帧的灰度差值图划分为边长 `--block-size`（默认 16）的方块。每块取绝对差的平均值，所有块的最大值作为后一帧的变化量。
计算在 320×180 分辨率上进行。块内取平均抑制噪点。
全局平均绝对差写入 `manifest.json`，不参与排序。

### 选帧

每槽内变化量最大的帧被选中。变化量不超过 `--noise-floor` 时改取槽内靠中间的一帧。
`--noise-floor` 默认 0，即始终取变化量最大的帧。

### 自适应采样

开启 `--adaptive` 后，采样频率不再固定。以 `--max-fps` 为基准网格（槽宽为其倒数），按固定 1 秒的窗口统计活动度。

每个窗口中，每个基准槽保留候选帧里变化量最大的一帧。窗口活动度取这些槽变化量的平均值（只看有帧的槽）。
由活动度线性映射出目标帧率：活动度不高于 `--adapt-low` 时取 `--min-fps`，不低于 `--adapt-high` 时取 `--max-fps`，中间按比例过渡。
目标帧数等于目标帧率乘窗口时长，夹到上下限；同时不超过窗口内有帧的基准槽数，也不超过源帧率。

窗口按目标帧数切分为连续区段，每段取段内活动度最高的候选帧，区段首尾相接覆盖整个窗口。每段对应一个格子，起止时间可变；段内确实没有源帧时输出空帧。
因此每张图覆盖的时间跨度会随画面变化而变化，每帧也带明确时长，可按帧时长重建时间轴。

### 固定预算采样

开启 `--budget` 后，总帧数由预算决定：`round(--budget-fps × 区间时长)`。默认预算 15 fps；每个 1 秒窗口帧数下限 1、上限 30（`--min-fps` / `--max-fps`）。

预算模式需要先完整扫描一遍：以 `--max-fps` 为基准网格（槽宽为其倒数），每个基准槽保留候选帧里变化量最大的一帧并记录得分，这一遍不保留像素。

分配前先对窗口活动度做时间平滑：上升用约 1.2 秒、下降用 `--budget-decay` 指定的时间常数（默认 3.5 秒），再对最近三个窗口做 [2,1,1] 前向加权。画面变化结束后帧率会缓慢回落，短暂的活动度下降也不会让帧率突然掉下去；衰减常数越大，回落越慢。

随后在「每窗口帧数有上下限、总帧数固定」的约束下做平滑分配：权重取平滑后活动度的平方根，压缩尖峰片段的影响，避免变化中等的片段被尖峰片段挤到下限。目标等价于最大化各窗口 `sqrt(活动度) × log(帧数)` 之和，连续最优解为 `clamp(λ × sqrt(活动度), 下限, 上限)`；对 λ 二分求出唯一解后，用最大余数法取整，保证总帧数精确等于预算。

分配完成后，每个窗口按帧数切成等长子段，每段取段内得分最高的候选帧。窗口内播放帧率就是分到的帧数，不会出现「几帧挤在开头、后半段停住」的突发感。

选中的槽按时间排序，相邻两帧之间形成一个连续区段：第一段从区间起点开始，最后一段到区间终点。每段对应一个格子，起止时间可变，最后一张图可能不满。

第二遍解码按第一遍记录的帧号抓取选中帧并拼图，因此预算模式会解码两遍；`--dry-run` 只跑第一遍并写 `manifest.json`。

### 格内密集打包

开启 `--dense-pack` 后，在已选出的每张图内追加一次按图流式解码：计算每格候选帧与峰值帧的最大块均差，按该离散度排序，把固定名额（`--dense-cells`）分配给最突出的格。被细分的格改为 2×2 子格，从候选里以峰值帧起手、逐帧加入「与已选子帧的最小两两差异不低于 `max(2, --dense-novelty × 本格最大两两差)`」的帧，最多 4 帧，按时间升序排列；不足的空子格填深灰 unused，不写 EMPTY。候选不足 2 帧的格不细分，图片数、文件名与时间轴覆盖均不变。`manifest.json` 的格增加 `kind` 与 `subCells`，`summary.frames` 记实际帧数。

### 拼图

选中的帧缩放到 `--cell` 指定的单格尺寸，宽高比不变，不足处补边。
按 `--layout` 排成网格。格子数多于帧数时，剩余格子填深灰色。
相邻格子间距 `--gap` 像素，画布底色白色。

### 时间码

时间码文字取 Roboto Mono 字形，经 `opentype.js` 转为 SVG 路径后合成到图片。
渲染不使用 SVG `<text>`，不读取系统字体。

## 输入格式

输入由 ffmpeg 按文件内容探测，扩展名不参与判断；ffmpeg 能解码的容器与编码都可以作为输入（MP4、MKV、MOV、WebM、AVI 等）。另外直接支持动图输入：

- GIF 与 APNG 按与视频相同的槽规则处理：帧按真实时间戳归槽，没有源帧的槽输出空帧，槽位不压实。
- APNG 容器没有总时长字段，工具按帧表（pts + duration）推算时长，`manifest.json` 的 `source.durationSource` 记为 `packets`。
- 动图的透明通道：输出 `png` / `webp` 时原样保留（画布为 RGBA，帧的透明区域在输出图中透明，格子间隙与四周留白仍为白色）；输出 `jpg` 时格式不支持 alpha，透明区域合成到黑色背景。
- 只有一帧的静态图片（PNG/JPG/单帧 GIF）不是视频或动图，直接报错。
- 动画 WebP 需要 ffmpeg 支持 `ANIM/ANMF`；当前 ffmpeg 构建不支持时会直接报错，可先转换为 GIF/APNG。
- 动图帧率通常低于默认的每秒 20 槽，缺帧的槽会输出空帧（与低帧率视频一致）；预算模式的总帧数由 `--budget-fps` 决定，超过源能提供的帧数时会报错，需要调低预算。
- `manifest.json` 的 `source` 段记录 `codec`、`formatName`、`animated`、`frameCount`、`durationSource`、`hasAlpha`，便于核对。

## 安装

```bash
npm install
npm run install:ffmpeg
```

`npm run install:ffmpeg` 获取 LGPL 构建的 ffmpeg 与 ffprobe 到 `vendor/ffmpeg/`。系统 PATH 上已有两者时可跳过。

## 使用

```bash
node bin/cli.mjs input.mp4 -o out
node bin/cli.mjs input.mp4 -o out --start 5 --end 10 --slots-per-second 10
node bin/cli.mjs input.mp4 -o out --layout 2x1 --frames-per-sheet 2 --stamp-pos 右下 --stamp-dir 竖向
node bin/cli.mjs input.mp4 -o out --adaptive
node bin/cli.mjs input.mp4 -o out --adaptive --min-fps 1 --max-fps 30 --adapt-low 0.5 --adapt-high 20
node bin/cli.mjs input.mp4 -o out --adaptive --adapt-auto
node bin/cli.mjs input.mp4 -o out --budget
node bin/cli.mjs input.mp4 -o out --budget --budget-fps 10 --max-fps 30
node bin/cli.mjs input.mp4 -o out --dense-pack
node bin/cli.mjs input.mp4 -o out --layout 3x3 --dense-pack --dense-cells 9 --dense-novelty 0.35
```

`--dry-run` 正常完成分析决策并输出完整结果存档 `manifest.json`，不生成图片。`--help` 输出全部参数。

## 参数

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `-i, --input` |  | 输入视频或动图（GIF/APNG） |
| `-o, --out` | `./frames` | 输出目录 |
| `--start` | `0` | 截取起点，秒 |
| `--end` | 片尾 | 截取终点，秒 |
| `--slots-per-second` | `20` | 每秒槽数，即采样频率。自适应模式下作为 `--max-fps` 的默认值；预算模式不使用该参数 |
| `--adaptive` | 关 | 开启自适应采样 |
| `--budget` | 关 | 开启固定预算采样 |
| `--budget-fps` | `15` | 预算平均帧率，1-240，需在 `--min-fps` 与 `--max-fps` 之间 |
| `--min-fps` | 自适应 `2` / 预算 `1` | 每秒抽帧下限 |
| `--max-fps` | 自适应 `--slots-per-second` / 预算 `30` | 每秒抽帧上限，同时决定基准网格密度 |
| `--budget-decay` | `3.5` | 预算模式活动度衰减时间常数，秒，范围 0.1-60；越大掉帧越慢 |
| `--adapt-low` | `1` | 活动度不高于该值时使用下限帧率 |
| `--adapt-high` | `40` | 活动度不低于该值时使用上限帧率 |
| `--adapt-auto` | 关 | 只填充未显式指定的 `--adapt-low` / `--adapt-high`：按本片窗口活动度 P10 / P90 自动定阈；两个都显式指定时静默失效；跨度不足时退回 `1 / 40` |
| `--format` | `jpg` | `jpg` / `png` / `webp`；`jpeg` 等价于 `jpg`。png 与 webp 保留动图透明通道，jpg 按黑色合成透明区域 |
| `--quality` | `90` | 图片质量，1-100。png 为无损格式，此值映射为压缩级别 |
| `--layout` | `2x2` | 排版，列 x 行 |
| `--frames-per-sheet` | 排版格子数 | 每张图包含的帧数。超过格子数时报错 |
| `--cell` | `480x270` | 单格尺寸，宽 x 高 |
| `--gap` | `4` | 格子间距，像素 |
| `--annotate` | 开启 | 合成时间码 |
| `--no-annotate` |  | 关闭时间码，空帧横杠仍保留 |
| `--stamp-pos` | `tl` | 时间码位置：`tl` `tr` `bl` `br` `c` `t` `b` `l` `r`；中文可用：左上 右上 左下 右下 中间 上侧 下侧 左边 右边 |
| `--stamp-dir` | `h-lr` | 文字方向：`h-lr` `h-rl` `v-tb` `v-bt`；中文可用：从左至右横向 从右至左横向 从上至下竖向 从下至上竖向 |
| `--noise-floor` | `0` | 变化量地板，0-255 |
| `--block-size` | `16` | 局部变化检测的分块边长，采样像素 |
| `--dense-pack` | 关 | 在一格内多塞几张互不相似的帧（一格最多 2×2=4 帧），图片数与文件名不变 |
| `--dense-cells` | `1` | 每张图最多细分几格，不超过排版格子数；3×3 设为 9 时一张图最多 36 帧 |
| `--dense-novelty` | `0.35` | 子帧相对新鲜度门槛，0-1；越小越容易塞满四格 |
| `--dry-run` |  | 输出完整结果存档 `manifest.json`，不生成图片 |
| `--quiet` |  | 不打印进度 |

## 输出

图片文件名格式：

```text
<视频名>__t<起s>-<止s>__q<质量>__<排版>__<序号>.<扩展名>
```

时间取视频原始时间轴。示例：

```text
clip__t5.00s-5.40s__q90__2x2__00001.jpg
```

`manifest.json` 含 `schemaVersion`、`imagesWritten`、`output`、`range`、`params`、`source`、`summary`、`sheets`。`output` 描述画布尺寸、间距、单格尺寸、列行数与每图格数；`sheets` 每项对应一张图片，记录文件名、时间区间、画布尺寸与逐格的槽号、`rect`（画布坐标）、`kind`（当前为 `single`）、起止时间、时间戳、得分、候选帧数与选中依据。`--dry-run` 写出的存档与实际产物同构，文件名与坐标已定，只是不生成图片。

`params.preserveAlpha` 记录本次是否保留透明通道（输出 `png` / `webp` 且源含 alpha 时为 true）；`source` 段同时记录 `codec`、`formatName`、`animated`、`frameCount`、`durationSource`、`hasAlpha`，便于核对输入格式与动图信息。

自适应与预算模式下文件名格式不变，但每张图的时间跨度随密度变化。自适应模式 `params.mode` 为 `adaptive`，记录 `minFps`、`maxFps`、`windowSeconds`、`adaptLow`、`adaptHigh`；预算模式 `params.mode` 为 `budget`，记录 `budgetFps`、`budgetFrames`、`minFps`、`maxFps`、`windowSeconds`、`activityDecaySeconds`、`allocator`。两种模式的每格都额外记录 `end`、`duration`、`window` 与 `windowFps`，`summary` 增加 `windows` 与 `avgFps`。

`sheets` 在运行过程中逐张图写入磁盘，不在内存里累积整份记录；槽表也按图物化。因此超长视频的内存占用不随片长增长。

## 技能说明

`Skills/video-peak-frames/SKILL.md` 是给 AI 助手用的使用说明，按 agent skill 的形式组织。内容覆盖仓库获取、ffmpeg 安装、三种采样模式、每个参数及其对输出的影响、输出规模估算、manifest 结构与常见报错。人工使用这个工具时不必读它，按本文件其余章节即可。

## 测试

```bash
npm test
```

## 许可证

本项目以 MIT 许可证发布，见 `LICENSE`。

依赖的许可证：

| 组件 | 许可证 |
| --- | --- |
| sharp | Apache-2.0 |
| sharp 的 libvips 预编译二进制（`@img/sharp-libvips-*`） | LGPL-3.0-or-later |
| opentype.js | MIT |
| @expo-google-fonts/roboto-mono | MIT 与 SIL Open Font License 1.1 |
| Roboto Mono 字体 | SIL Open Font License 1.1 |

ffmpeg 与 ffprobe 的可执行文件不随本项目分发。运行时按以下顺序查找：

1. 环境变量 `VPF_FFMPEG` 与 `VPF_FFPROBE`
2. 系统 PATH
3. `vendor/ffmpeg/`，由 `scripts/install-ffmpeg.mjs` 获取，为不含 `--enable-gpl` 的 LGPL 构建

`vendor/` 不进入版本库与发布物。ffmpeg 以独立进程方式调用，本项目代码不与其链接。

sharp 的 libvips 预编译二进制为 LGPL-3.0-or-later。分发含该二进制的产物时，附 LGPL-3.0 许可证全文，并保留替换 libvips 的途径。
