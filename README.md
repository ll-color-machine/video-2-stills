# video-2-stills

Generate printable still strips and contact sheets from a video file. The CLI pulls evenly spaced frames with `ffmpeg`, arranges them into column strips with ImageMagick, and optionally composes finished poster pages (PNG and PDF).

## Requirements
- Node.js (v14+ recommended)
- `ffmpeg` and `ffprobe` available on your PATH
- ImageMagick tools (`magick`, `convert`, and `identify`)

## Install
```sh
npm install
npm link   # exposes the CLI as `v2s`
```
You can also run the tool without linking via `node cli.js` or `npx --yes ./cli.js`.

## Usage
```sh
v2s <input> [options]
```
`<input>` accepts a single video file by default. Pass `--folder` to process every supported video inside a directory.

Example:
```sh
v2s ~/Movies/sample.mp4 --stills-per-second 0.5 --paper-size 11x17 --pdf
```

## Options
- `-s, --stills-per-second <number>`: Stills to grab each second (default: `1`).
- `-H, --height <inches>`: Height of each still in the grid (default: `1` inch).
- `-P, --pdf`: Also export a multi-page PDF contact sheet.
- `-p, --paper-size <size>`: Target paper size when laying out pages. Allowed: `11x17`, `letter`, `8.5x11` (default: `11x17`).
- `-F, --folder`: Treat the input path as a folder and render every video inside (extensions: `.mp4`, `.mov`, `.mkv`, `.avi`, `.m4v`, `.webm`).
- `--help`: Show the full usage guide.

## Output
For each processed video a sibling directory named after the source file is created:
```
<video-name>/
└── stills/
    ├── frames/   # individual PNG frames extracted by ffmpeg
    ├── strips/   # assembled column-major poster pages (PNG)
    └── .tmp_columns/  # intermediate files (safe to delete)
```
When `--pdf` is supplied, a `<video-name>_grid.pdf` is written alongside the PNG pages.

## Tips
- The tool enforces that required binaries exist up front; install missing dependencies before running.
- Increase `--stills-per-second` for denser sheets or lower it to keep page counts manageable.
- Adjust `--height` and `--paper-size` together to match your intended print size and resolution (300 DPI).
