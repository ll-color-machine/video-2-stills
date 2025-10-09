#!/usr/bin/env node
/* eslint-disable no-console */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');

const DPI = 300;                     // print density
const DEFAULT_STILLS_PER_SECOND = 1; // 1 still per second
const DEFAULT_STILL_HEIGHT_IN = 1;   // 1" tall
const DEFAULT_PAPER_SIZE = '11x17';
const LAYOUT_MARGIN_IN = 1;          // usable area = paper size minus this margin
const PAPER_SIZES = {
  '11x17': { width: 11, height: 17 },
  letter: { width: 8.5, height: 11 },
  '8.5x11': { width: 8.5, height: 11 }
};

// ---------- utils ----------
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        err.stdout = stdout;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}
async function ensureDir(p) { await fsp.mkdir(p, { recursive: true }); }
async function exists(p) { try { await fsp.access(p); return true; } catch { return false; } }
function die(msg) { console.error(msg); process.exit(1); }
function chunk(arr, size) { const out = []; for (let i=0;i<arr.length;i+=size) out.push(arr.slice(i,i+size)); return out; }
function sortByName(a,b){ return a.localeCompare(b); }
// Quote for ImageMagick list files: each path on its own line, wrapped in quotes.
// Also escape " and \ to be safe.
function quoteIMPath(p) { return `"${String(p).replace(/([\"\\])/g, '\\$1')}"`; }

// ---------- tool detection ----------
async function whichVersion(cmd, args = ['-version']) {
  try { await run(cmd, args); return true; } catch { return false; }
}
async function detectTools() {
  const haveFfmpeg = await whichVersion('ffmpeg', ['-version']);
  const haveFfprobe = await whichVersion('ffprobe', ['-version']);
  if (!haveFfmpeg) die('Missing dependency: ffmpeg');
  if (!haveFfprobe) die('Missing dependency: ffprobe');

  const haveMagick = await whichVersion('magick', ['-version']);
  const haveConvert = await whichVersion('convert', ['-version']);
  const haveIdentify = (await whichVersion('identify', ['-version'])) || (await whichVersion('magick', ['identify','-version']));
  if (!haveMagick && !haveConvert) die('Missing dependency: ImageMagick (magick or convert)');
  if (!haveIdentify) die('Missing dependency: ImageMagick identify');

  return { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', magickBase: haveMagick ? 'magick' : 'convert' };
}

// ---------- probing ----------
async function probeFfprobeJSON(ffprobeCmd, videoPath) {
  const { stdout } = await run(ffprobeCmd, [
    '-v','error',
    '-select_streams','v:0',
    '-show_entries','stream=width,height,display_aspect_ratio',
    '-of','json',
    videoPath
  ]);
  const j = JSON.parse(stdout);
  const s = j && j.streams && j.streams[0];
  if (!s) return null;
  const w = Number(s.width), h = Number(s.height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w<=0 || h<=0) return null;
  return { width:w, height:h };
}
async function probeViaProbeFrame(tools, videoPath, tmpDir, frameHeightPx) {
  const probe = path.join(tmpDir, 'probe_frame.png');
  await run(tools.ffmpeg, [
    '-hide_banner','-loglevel','error','-y',
    '-i', videoPath,
    '-frames:v','1',
    '-vf', `scale=-1:${frameHeightPx}:flags=lanczos`,
    probe
  ]);
  if (!(await exists(probe))) return null;
  let out;
  try { out = await run('identify', ['-format','%w %h', probe]); }
  catch { out = await run('magick', ['identify','-format','%w %h', probe]); }
  const [wStr,hStr] = String(out.stdout).trim().split(/\s+/);
  const w = Number(wStr), h = Number(hStr);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w<=0 || h<=0) return null;
  return { width:w, height:h, scaledProbe:true };
}
function computeLayout({ width, height }, { frameHeightInches, frameHeightPx, pageWidthInches, pageHeightInches, dpi }) {
  const ar = width / height;
  const stillWidthInches = ar * frameHeightInches;
  const stillWidthPx = Math.round(frameHeightPx * ar);
  const usableHeightInches = Math.max(frameHeightInches, pageHeightInches - LAYOUT_MARGIN_IN);
  const usableWidthInches = Math.max(stillWidthInches, pageWidthInches - LAYOUT_MARGIN_IN);
  const maxRows = Math.max(1, Math.floor(usableHeightInches / frameHeightInches));
  const maxCols = Math.max(1, Math.floor(usableWidthInches / stillWidthInches));
  return {
    ar,
    stillWidthInches,
    stillWidthPx,
    usableHeightInches,
    usableWidthInches,
    maxRows,
    maxCols,
    pageWpx: Math.round(pageWidthInches * dpi),
    pageHpx: Math.round(pageHeightInches * dpi)
  };
}

// ---------- imagemagick wrappers ----------
async function imAppendVertical(magickBase, listPath, outPath) {
  // INPUTS FIRST → operation → output
  if (magickBase === 'magick') {
    await run('magick', ['@'+listPath, '-append', outPath]);
  } else {
    await run('convert', ['@'+listPath, '-append', outPath]);
  }
}
async function imAppendHorizontalAndPad(magickBase, pageListPath, outPath, pageWpx, pageHpx) {
  const args = [
    '@'+pageListPath,               // list FIRST; each line is quoted path
    '+append',
    '-units','PixelsPerInch','-density',`${DPI}x${DPI}`,
    '-background','white','-gravity','northwest',
    '-extent',`${pageWpx}x${pageHpx}`,
    outPath
  ];
  if (magickBase === 'magick') await run('magick', args);
  else await run('convert', args);
}

// ---------- main ----------
(async () => {
  const parser = yargs(hideBin(process.argv))
    .scriptName(path.basename(process.argv[1] || 'v2s'))
    .usage('$0 <input> [options]')
    .command('$0 <input>', false, y => (
      y.positional('input', {
        describe: 'Path to a video file (or folder when using --folder)',
        type: 'string'
      })
    ))
    .option('stills-per-second', {
      alias: ['s', 'fps'],
      type: 'number',
      default: DEFAULT_STILLS_PER_SECOND,
      describe: 'Number of stills to grab per second of footage'
    })
    .option('height', {
      alias: 'H',
      type: 'number',
      default: DEFAULT_STILL_HEIGHT_IN,
      describe: 'Height of each still (inches) in the output grid'
    })
    .option('pdf', {
      alias: 'P',
      type: 'boolean',
      default: false,
      describe: 'Also emit a PDF grid alongside the PNG pages'
    })
    .option('paper-size', {
      alias: 'p',
      choices: Object.keys(PAPER_SIZES),
      default: DEFAULT_PAPER_SIZE,
      describe: 'Paper size to target when assembling the grid'
    })
    .option('folder', {
      alias: 'F',
      type: 'boolean',
      default: false,
      describe: 'Treat the input path as a folder and process every video inside it'
    })
    .strict()
    .help()
    .wrap(null)
    .check(parsed => {
      if (!parsed.input) throw new Error('Input path is required.');
      if (!Number.isFinite(parsed.stillsPerSecond) || parsed.stillsPerSecond <= 0) {
        throw new Error('stills-per-second must be a positive number.');
      }
      if (!Number.isFinite(parsed.height) || parsed.height <= 0) {
        throw new Error('height must be a positive number of inches.');
      }
      return true;
    })
    .strictCommands();

  const argv = parser.parseSync();

  const inputPath = path.resolve(argv.input);
  const stillsPerSecond = argv.stillsPerSecond;
  const stillHeightInches = argv.height;
  const generatePdf = argv.pdf;
  const paperSizeKey = argv.paperSize;
  const paperSize = PAPER_SIZES[paperSizeKey];
  const treatAsFolder = argv.folder;
  const frameHeightPx = Math.max(1, Math.round(stillHeightInches * DPI));

  if (!(await exists(inputPath))) die(`Input not found: ${inputPath}`);

  const tools = await detectTools();

  const targets = [];
  if (treatAsFolder) {
    const stat = await fsp.stat(inputPath);
    if (!stat.isDirectory()) die(`--folder was set but path is not a directory: ${inputPath}`);
    const entries = await fsp.readdir(inputPath);
    for (const entry of entries) {
      const full = path.join(inputPath, entry);
      const entryStat = await fsp.stat(full);
      if (!entryStat.isFile()) continue;
      const ext = path.extname(entry).toLowerCase();
      if (!['.mp4', '.mov', '.mkv', '.avi', '.m4v', '.webm'].includes(ext)) continue;
      targets.push(full);
    }
    if (targets.length === 0) {
      console.log(`>> No supported video files found in folder: ${inputPath}`);
      return;
    }
  } else {
    const videoStat = await fsp.stat(inputPath);
    if (!videoStat.isFile()) die(`Input is not a file: ${inputPath}`);
    targets.push(inputPath);
  }

  targets.sort((a, b) => a.localeCompare(b));

  for (const videoPath of targets) {
    await processVideo({
      videoPath,
      tools,
      stillsPerSecond,
      frameHeightPx,
      stillHeightInches,
      paperSize,
      generatePdf
    });
  }
})().catch(err => {
  console.error('Unexpected error:', err && err.message ? err.message : err);
  if (err && err.stderr) console.error(err.stderr);
  process.exit(1);
});

async function processVideo({ videoPath, tools, stillsPerSecond, frameHeightPx, stillHeightInches, paperSize, generatePdf }) {

  console.log('\n====================================');
  console.log(`>> Processing video: ${videoPath}`);

  // Output to: <videoDir>/<videoBaseNoExt>/stills/{frames,strips}
  const videoDir = path.dirname(videoPath);
  const videoBase = path.basename(videoPath, path.extname(videoPath));
  const baseOutDir = path.join(videoDir, videoBase);
  const stillsDir = path.join(baseOutDir, 'stills');
  const framesDir = path.join(stillsDir, 'frames');
  const stripsDir = path.join(stillsDir, 'strips');
  const tmpDir = path.join(stillsDir, '.tmp_columns');
  await Promise.all([ensureDir(framesDir), ensureDir(stripsDir), ensureDir(tmpDir)]);

  // Probe dims
  const paperWidthInches = paperSize.width;
  const paperHeightInches = paperSize.height;

  console.log('>> Probing video dimensions via ffprobe JSON…');
  let dims = null;
  try { dims = await probeFfprobeJSON(tools.ffprobe, videoPath); } catch { dims = null; }
  if (!dims) {
    console.log('>> ffprobe failed or returned no dimensions; falling back to probe-frame method…');
    dims = await probeViaProbeFrame(tools, videoPath, tmpDir, frameHeightPx);
    if (!dims) die('ERROR: Could not determine video dimensions (both probes failed).');
  }

  const layout = computeLayout(dims, {
    frameHeightInches: stillHeightInches,
    frameHeightPx,
    pageWidthInches: paperWidthInches,
    pageHeightInches: paperHeightInches,
    dpi: DPI
  });
  console.log(`>> Video dims: ${dims.width}x${dims.height} (AR=${layout.ar.toFixed(6)})`);
  console.log(`>> Each still: ${layout.stillWidthPx}px × ${frameHeightPx}px (= ${layout.stillWidthInches.toFixed(4)}" × ${stillHeightInches.toFixed(4)}")`);
  console.log(`>> Max columns per page (<= ${layout.usableWidthInches.toFixed(4)}" usable width): ${layout.maxCols}`);
  console.log(`>> Frames per column (<= ${layout.usableHeightInches.toFixed(4)}" usable height): ${layout.maxRows}`);

  // Extract frames scaled to the requested still height
  console.log(`>> Extracting frames at ${stillsPerSecond} fps → ${framesDir}`);
  const framePattern = path.join(framesDir, 'frame_%06d.png');
  await run(tools.ffmpeg, [
    '-hide_banner','-loglevel','error','-y',
    '-i', videoPath,
    '-vf', `fps=${stillsPerSecond},scale=-1:${frameHeightPx}:flags=lanczos`,
    framePattern
  ]);

  // Collect frames
  const entries = await fsp.readdir(framesDir);
  const frames = entries.filter(f => /^frame_\d{6}\.png$/.test(f)).sort(sortByName).map(f => path.join(framesDir, f));
  if (frames.length === 0) die('ERROR: No frames extracted. Check ffmpeg output/codec.');
  console.log(`>> Extracted ${frames.length} frames.`);

  // Build columns — write list files with QUOTED paths
  console.log(`>> Building column images (${layout.maxRows} frames per column, top→bottom)…`);
  const frameChunks = chunk(frames, layout.maxRows);
  const colFiles = [];
  for (let i = 0; i < frameChunks.length; i++) {
    const listPath = path.join(tmpDir, `col_list_${String(i).padStart(5,'0')}.txt`);
    const outCol = path.join(tmpDir, `col_${String(i).padStart(5,'0')}.png`);
    const content = frameChunks[i].map(quoteIMPath).join('\n') + '\n';
    await fsp.writeFile(listPath, content, 'utf8');
    await imAppendVertical(tools.magickBase, listPath, outCol);
    if (!(await exists(outCol))) {
      const dbg = await fsp.readFile(listPath, 'utf8');
      console.error('Failed to create column; list was:\n' + dbg);
      die(`Failed to create column image: ${outCol}`);
    }
    colFiles.push(outCol);
  }
  console.log(`>> Built ${colFiles.length} column images.`);

  // Assemble pages — again, QUOTED paths in list file
  console.log(`>> Assembling pages (left→right, ${layout.maxCols} columns per page) → ${stripsDir}`);
  const pages = chunk(colFiles, layout.maxCols);
  const pageFiles = [];
  for (let p = 0; p < pages.length; p++) {
    const pageList = path.join(tmpDir, `page_list_${String(p+1).padStart(5,'0')}.txt`);
    const outPage  = path.join(stripsDir, `page_${String(p+1).padStart(3,'0')}.png`);
    const content = pages[p].map(quoteIMPath).join('\n') + '\n';
    await fsp.writeFile(pageList, content, 'utf8');

    try {
      await imAppendHorizontalAndPad(tools.magickBase, pageList, outPage, layout.pageWpx, layout.pageHpx);
    } catch (e) {
      const dbg = await fsp.readFile(pageList, 'utf8');
      console.error('ImageMagick failed while assembling a page. Page list was:\n' + dbg);
      throw e;
    }
    if (!(await exists(outPage))) die(`Failed to create page: ${outPage}`);
    pageFiles.push(outPage);
    console.log(`   → ${outPage}`);
  }

  let pdfPath = null;
  if (generatePdf && pageFiles.length > 0) {
    console.log('>> Creating PDF grid…');
    const pdfListPath = path.join(tmpDir, 'pdf_list.txt');
    const listContent = pageFiles.map(quoteIMPath).join('\n') + '\n';
    await fsp.writeFile(pdfListPath, listContent, 'utf8');
    pdfPath = path.join(stillsDir, `${videoBase}_grid.pdf`);
    const pdfPageWidthPt = Math.round(paperWidthInches * 72);
    const pdfPageHeightPt = Math.round(paperHeightInches * 72);
    const args = [
      '@'+pdfListPath,
      '-units','PixelsPerInch','-density',`${DPI}x${DPI}`,
      '-define',`pdf:fit-page=${pdfPageWidthPt}x${pdfPageHeightPt}`,
      '-define','pdf:use-cropbox=true',
      pdfPath
    ];
    if (tools.magickBase === 'magick') await run('magick', args);
    else await run('convert', args);
    if (!(await exists(pdfPath))) die(`Failed to create PDF: ${pdfPath}`);
    console.log(`   → ${pdfPath}`);
  }

  console.log('>> Done.');
  console.log(`Frames:   ${framesDir}`);
  console.log(`Posters:  ${stripsDir} (${paperWidthInches}"×${paperHeightInches}" at ${DPI} DPI; column-major order)`);
  if (pdfPath) console.log(`PDF:      ${pdfPath}`);
}
