# video-peak-frames

Video frame extraction tool. It splits a video into fixed-length time slots, picks the frame with the highest change in each slot, and composes the frames into images. Two further modes distribute the frame rate according to how much the picture changes: adaptive sampling and fixed-budget sampling.

## Features

- Input is detected by ffmpeg from the file content: video containers (MP4/MKV/MOV/WebM/AVI and others) and GIF/APNG animations are accepted directly.
- Frames are assigned to slots by their real timestamps. A slot without a source frame produces an empty frame, which occupies one cell and leaves the position of other frames unchanged.
- Change is measured as a local peak, so local change and global change count equally.
- Adaptive sampling: busy segments get more frames and quiet segments get fewer, with a frame rate clamped between a lower and an upper bound; segments tile the timeline.
- Fixed-budget sampling: given an average frame rate budget, a full scan is followed by a smooth allocation by change, so the total frame count is fixed and the image count is determined
- Intra-cell dense packing (optional): subdivide busy cells so one cell holds up to 4 mutually dissimilar frames, without changing the image count or layout.
- Time range, slots per second, image format and quality, layout, and frames per image are configurable.
- A timecode can be composited into the images, with selectable position and text direction.
- File names carry the video name, time range, image quality, and layout.
- Each sheet is composed as soon as its frames are known, and frame buffers are released immediately; the manifest is written incrementally, so memory use does not grow with video length.
- `manifest.json` records the timestamp, score, candidate count, and selection basis of every slot.

## Algorithm

### Time slots

The time range is divided into consecutive slots of fixed width. The width is the reciprocal of `--slots-per-second`, default 20 slots per second, that is 50 milliseconds per slot.
Slot i covers `[i / n, (i + 1) / n)` seconds, where n is the slots per second. Each frame falls into the slot that contains its timestamp.
When the frame rate is lower than the slots per second, some slots hold no frame. Those slots produce empty frames.

### Change

The absolute difference of two consecutive frames is divided into blocks of `--block-size` pixels on the side, default 16. For each block the mean absolute difference is taken; the maximum over all blocks is the change of the later frame.
The computation runs at 320×180. Averaging within a block suppresses noise.
The global mean absolute difference is written to `manifest.json` and is not used for ranking.

### Selection

The frame with the highest change in a slot is selected. When the change does not exceed `--noise-floor`, a frame near the middle of the slot is selected instead.
`--noise-floor` defaults to 0, which selects the highest change in every case.

### Adaptive sampling

With `--adaptive` the sampling rate is no longer fixed. `--max-fps` defines the base grid (its reciprocal is the slot width), and the timeline is divided into fixed one-second windows for activity statistics.

Inside a window, every base slot keeps the highest-change candidate frame. The window activity is the mean change of those slots, counting only slots that have a frame.
A target frame rate is mapped linearly from the activity: at or below `--adapt-low` it is `--min-fps`, at or above `--adapt-high` it is `--max-fps`, with a proportional transition in between.
The target frame count is the target rate times the window duration, clamped to both bounds; it never exceeds the number of occupied base slots nor the source frame rate.

The window is split into that many consecutive segments, each taking the highest-change candidate frame inside it; segments tile the whole window. Every segment occupies one cell and may have a different duration. A segment without any source frame produces an empty frame.
A sheet therefore covers a time span that depends on the amount of change, and every frame carries a duration, so the timeline can be reconstructed from the frames.

### Fixed-budget sampling

With `--budget` the total frame count is fixed by the budget: `round(--budget-fps × range duration)`. The default budget is 15 fps; each one-second window is clamped between 1 and 30 frames (`--min-fps` / `--max-fps`).

Budget mode first scans the whole range once: `--max-fps` defines the base grid (its reciprocal is the slot width), every base slot keeps the highest-change candidate frame, and only its score is retained; no pixels are kept in this pass.

Before allocation the window activity is smoothed over time: about 1.2 seconds on the way up and the decay constant from `--budget-decay` (3.5 seconds by default) on the way down, followed by a [2,1,1] forward weighting over the latest three windows. After a change ends the frame rate falls back gradually, and brief dips in activity no longer cause a sudden drop; a larger decay constant makes the fall slower.

The frame budget is then allocated smoothly under the constraint that every window stays within its bounds and the total is exact: the weight of a window is the square root of its smoothed activity, which compresses the influence of spike segments so that moderately changing segments are not pushed to their lower bound. This is equivalent to maximizing the sum of `sqrt(activity) × log(frames)`; the continuous optimum is `clamp(λ × sqrt(activity), lower, upper)`. A bisection finds the unique λ, and the largest-remainder method rounds the result while keeping the total frame count exact.

After allocation every window is split into equal-length sub-segments, one per frame, and each sub-segment keeps its highest-score candidate. The playback frame rate inside a window therefore matches its allocated frame count, with no burst at the start and no long freeze at the end.

Selected slots are sorted by time and consecutive frames form the segments: the first segment starts at the range start and the last one ends at the range end. Every segment occupies one cell and may have a different duration; the last sheet may be partially filled.

A second decode pass fetches the selected frame indices recorded by the first pass and composes the sheets, so budget mode decodes twice; `--dry-run` runs only the first pass and writes `manifest.json`.

### Intra-cell dense packing

With `--dense-pack`, a streaming second pass over each sheet decodes its time span and scores each cell's candidates against the peak frame using the same block-peak metric. Cells are ranked by that dispersion and a fixed quota (`--dense-cells`) is given to the most prominent ones. A chosen cell becomes a 2x2 sub-grid: starting from the peak frame, frames are added one by one while their minimum pairwise difference to already chosen sub-frames is at least `max(2, --dense-novelty × the cell's maximum pairwise difference)`, up to 4 frames, ordered by time. Unused sub-cells are filled with dark gray `unused`, never `EMPTY`. Cells with fewer than 2 candidates are not subdivided; image count, file names, and timeline coverage are unchanged. Each cell in `manifest.json` gains `kind` and `subCells`; `summary.frames` counts actual frames.

### Composition

Selected frames are scaled to the cell size given by `--cell`, keeping aspect ratio and padding the rest.
Cells are arranged in the grid given by `--layout`. When the grid has more cells than frames, the remaining cells are filled with dark gray.
Adjacent cells are separated by `--gap` pixels on a white canvas.

### Timecode

Timecode text is taken from the Roboto Mono glyph outlines, converted to SVG paths by `opentype.js`, and composited into the image.
Rendering does not use SVG `<text>` and does not read system fonts.

## Input formats

The input format is detected by ffmpeg from the file content; the extension is not used. Any container and codec that ffmpeg can decode works (MP4, MKV, MOV, WebM, AVI, and others). Animated images are supported directly:

- GIF and APNG follow the same slot rules as video: frames are assigned by their real timestamps, slots without a source frame produce empty frames, and slot positions are never compacted.
- An APNG container has no total duration field, so the duration is derived from the frame table (pts + duration) and `source.durationSource` in `manifest.json` is recorded as `packets`.
- Transparency of animated images is preserved in `png` / `webp` output (the canvas is RGBA: transparent areas of frames stay transparent while cell gaps and margins stay white). `jpg` cannot store alpha, so transparent areas are composited onto a black background.
- A static image with a single frame (PNG/JPG/single-frame GIF) is not a video or animation and is rejected.
- Animated WebP needs ffmpeg support for `ANIM/ANMF`; when the installed build does not support it, the tool reports an error and the file should be converted to GIF/APNG first.
- Animated images usually have a lower frame rate than the default 20 slots per second, so slots without a source frame become empty frames, exactly as for low-frame-rate video. In budget mode the total frame count comes from `--budget-fps`; when it exceeds what the source can provide the tool reports an error with the reachable upper bound.
- The `source` section of `manifest.json` records `codec`, `formatName`, `animated`, `frameCount`, `durationSource`, and `hasAlpha`.

## Install

```bash
npm install
npm run install:ffmpeg
```

`npm run install:ffmpeg` fetches an LGPL build of ffmpeg and ffprobe into `vendor/ffmpeg/`. It can be skipped when both are already on the system PATH.

## Usage

```bash
node bin/cli.mjs input.mp4 -o out
node bin/cli.mjs input.mp4 -o out --start 5 --end 10 --slots-per-second 10
node bin/cli.mjs input.mp4 -o out --layout 2x1 --frames-per-sheet 2 --stamp-pos br --stamp-dir v-tb
node bin/cli.mjs input.mp4 -o out --adaptive
node bin/cli.mjs input.mp4 -o out --adaptive --min-fps 1 --max-fps 30 --adapt-low 0.5 --adapt-high 20
node bin/cli.mjs input.mp4 -o out --adaptive --adapt-auto
node bin/cli.mjs input.mp4 -o out --budget
node bin/cli.mjs input.mp4 -o out --budget --budget-fps 10 --max-fps 30
node bin/cli.mjs input.mp4 -o out --dense-pack
node bin/cli.mjs input.mp4 -o out --layout 3x3 --dense-pack --dense-cells 9 --dense-novelty 0.35
```

`--dry-run` completes the full analysis and writes the complete result archive `manifest.json` without generating images. `--help` lists all options.

## Options

| Option | Default | Description |
| --- | --- | --- |
| `-i, --input` |  | Input video or animated image (GIF/APNG) |
| `-o, --out` | `./frames` | Output directory |
| `--start` | `0` | Range start in seconds |
| `--end` | end of video | Range end in seconds |
| `--slots-per-second` | `20` | Slots per second, the sampling rate. Used as the default of `--max-fps` in adaptive mode; unused in budget mode |
| `--adaptive` | off | Enable adaptive sampling |
| `--budget` | off | Enable fixed-budget sampling |
| `--budget-fps` | `15` | Budget average frame rate, 1-240, between `--min-fps` and `--max-fps` |
| `--min-fps` | adaptive `2` / budget `1` | Lower bound of the frame rate |
| `--max-fps` | adaptive `--slots-per-second` / budget `30` | Upper bound of the frame rate, which also sets the base grid density |
| `--budget-decay` | `3.5` | Activity decay time constant in seconds for budget mode, 0.1-60; larger falls back more slowly |
| `--adapt-low` | `1` | Activity at or below this value uses the lower rate |
| `--adapt-high` | `40` | Activity at or above this value uses the upper rate |
| `--adapt-auto` | off | Fill only the unspecified `--adapt-low` / `--adapt-high` from this clip's window activity P10 / P90; silently no-op when both are given; falls back to `1 / 40` when the spread is too small |
| `--format` | `jpg` | `jpg` / `png` / `webp`; `jpeg` is an alias of `jpg`. `png` and `webp` preserve transparency of animated images; `jpg` composites it onto black |
| `--quality` | `90` | Image quality, 1-100. png is lossless; the value maps to the compression level |
| `--layout` | `2x2` | Layout as columns x rows |
| `--frames-per-sheet` | cells of layout | Frames per image. Errors out when it exceeds the cell count |
| `--cell` | `480x270` | Cell size as width x height |
| `--gap` | `4` | Gap between cells in pixels |
| `--annotate` | on | Composite the timecode |
| `--no-annotate` |  | Disable the timecode; the empty-frame mark remains |
| `--stamp-pos` | `tl` | Timecode position: `tl` `tr` `bl` `br` `c` `t` `b` `l` `r` |
| `--stamp-dir` | `h-lr` | Text direction: `h-lr` `h-rl` `v-tb` `v-bt` |
| `--noise-floor` | `0` | Change floor, 0-255 |
| `--block-size` | `16` | Block side for local change detection, in sample pixels |
| `--dense-pack` | off | Pack up to 4 dissimilar frames into a busy cell (2x2), keeping the image count and file names unchanged |
| `--dense-cells` | `1` | Maximum number of cells to subdivide per sheet, up to the layout cell count |
| `--dense-novelty` | `0.35` | Relative novelty threshold for sub-frames (0-1); lower fills all four sub-cells more easily |
| `--dry-run` |  | Write the complete result archive `manifest.json` without generating images |
| `--quiet` |  | Suppress progress output |

## Output

Image file names follow:

```text
<video>__t<start>s-<end>s__q<quality>__<layout>__<index>.<ext>
```

Times refer to the original video timeline. Example:

```text
clip__t5.00s-5.40s__q90__2x2__00001.jpg
```

`manifest.json` contains `schemaVersion`, `imagesWritten`, `output`, `range`, `params`, `source`, `summary`, and `sheets`. `output` describes canvas size, gap, cell size, grid dimensions, and cells per sheet. Each entry of `sheets` corresponds to one image and records its file name, time range, canvas size, and per-cell slot number, `rect` (canvas coordinates), `kind` (currently `single`), start/end times, timestamp, score, candidate count, and selection basis. The `--dry-run` archive is isomorphic to the full run: file names and coordinates are final, only image generation is skipped.

`params.preserveAlpha` records whether transparency was preserved (true when the output is `png` / `webp` and the source has alpha); the `source` section also records `codec`, `formatName`, `animated`, `frameCount`, `durationSource`, and `hasAlpha` for auditing the input and animation metadata.

In adaptive and budget modes the file name format is unchanged, but the time span of each image varies with the density. Adaptive mode sets `params.mode` to `adaptive` and records `minFps`, `maxFps`, `windowSeconds`, `adaptLow`, and `adaptHigh`; budget mode sets `params.mode` to `budget` and records `budgetFps`, `budgetFrames`, `minFps`, `maxFps`, `windowSeconds`, `activityDecaySeconds`, and `allocator`. In both modes every cell additionally records `end`, `duration`, `window`, and `windowFps`, and `summary` gains `windows` and `avgFps`.

Entries of `sheets` are appended to disk image by image instead of being accumulated in memory, and the slot table is materialized per image. Memory use therefore does not grow with the length of the input.

## Agent skill

`Skills/video-peak-frames/SKILL.md` is a usage document for an AI assistant, written in the agent skill format. It covers getting the repository, installing the ffmpeg binaries, the three sampling modes, every option together with its effect on the output, output size estimation, the manifest structure, and common errors. Readers who use the tool by hand can keep to this file.

## Test

```bash
npm test
```

## License

This project is released under the MIT License, see `LICENSE`.

Licenses of dependencies:

| Component | License |
| --- | --- |
| sharp | Apache-2.0 |
| prebuilt libvips binaries of sharp (`@img/sharp-libvips-*`) | LGPL-3.0-or-later |
| opentype.js | MIT |
| @expo-google-fonts/roboto-mono | MIT and SIL Open Font License 1.1 |
| Roboto Mono font | SIL Open Font License 1.1 |

The ffmpeg and ffprobe executables are not distributed with this project. At runtime they are located in this order:

1. Environment variables `VPF_FFMPEG` and `VPF_FFPROBE`
2. The system PATH
3. `vendor/ffmpeg/`, fetched by `scripts/install-ffmpeg.mjs`, an LGPL build without `--enable-gpl`

`vendor/` is kept out of the repository and out of any release artifact. ffmpeg is invoked as a separate process; this project does not link against it.

The prebuilt libvips binaries of sharp are LGPL-3.0-or-later. When distributing an artifact that contains them, include the LGPL-3.0 license text and keep libvips replaceable.
