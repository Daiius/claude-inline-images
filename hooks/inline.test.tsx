import { expect, test } from 'claude-code/testing'

/** 幅と高さだけ本物らしい PNG の先頭（hook は IHDR しか読まない） */
function fakePng(w: number, h: number): string {
  const b = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]
  for (const v of [w, h]) b.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255)
  b.push(8, 2, 0, 0, 0, 0, 0, 0, 0)
  return btoa(String.fromCharCode(...b))
}

const FILES: Record<string, { size: number; w: number; h: number }> = {
  '/x/ok.png': { size: 150_000, w: 1280, h: 800 },
  '/x/tall.png': { size: 10_000, w: 400, h: 3000 },
  '/x/big-file.png': { size: 3_600_000, w: 1100, h: 1100 },
  '/x/huge-pixels.png': { size: 120_000, w: 6000, h: 6000 },
  '/x/icon.png': { size: 2_000, w: 64, h: 64 },
  '/x/large.png': { size: 300_000, w: 4000, h: 4000 },
}

const CAPTION = '1-2 枚目: 棋譜詳細、3 枚目: 縦長'

async function draw($: any, on: any, files: string[], caption = CAPTION): Promise<string> {
  on('fs.stat', (_: any, e: any) => ({ value: { kind: 'file', size: FILES[e.path]!.size, mtimeMs: 1, isLink: false } }))
  on('fs.read', (_: any, e: any) => ({ value: { base64: fakePng(FILES[e.path]!.w, FILES[e.path]!.h) } }))
  const ui = await $.ui.mount({
    plugin: 'inline-images',
    surface: 'terminal',
    component: 'ToolResult',
    props: { tool: 'SendUserFile', tool_use_id: 't1', output: { caption, attachments: files.map(path => ({ path, size: 1, isImage: true })) }, isErrored: false },
    viewport: { columns: 120, rows: 40, isFullscreen: true },
  })
  const tree = JSON.stringify(await ui.drawn()).replace(/"png":"[^"]+"/g, '"png":"…"')
  await ui.unmount()
  return tree
}

test('1 枚は幅 60 セルまで・見出しは caption から', async ($: any, on: any) => {
  const tree = await draw($, on, ['/x/ok.png'])
  expect(tree).toContain('"columns":60,"rows":19')
  expect(tree).toContain('1. 棋譜詳細（ok.png）')
})

test('2 MiB を超えるファイルは読まずに理由を出す', async ($: any, on: any) => {
  expect(await draw($, on, ['/x/big-file.png'])).toContain('2.0 MiB を超えるので描きません')
})

test('辺が 4096 px を超える画像は描かない', async ($: any, on: any) => {
  const tree = await draw($, on, ['/x/huge-pixels.png'])
  expect(tree).toContain('6000×6000 px で、辺が 4096 px を超えるので描きません')
  expect(tree).not.toContain('"type":"Image"')
})

test('幅が足りれば横に並べ、縦長は高さの上限（行数の 60%）に収める', async ($: any, on: any) => {
  const tree = await draw($, on, ['/x/ok.png', '/x/ok.png', '/x/tall.png', '/x/big-file.png', '/x/huge-pixels.png'])
  expect(tree).toContain('"flexDirection":"row","flexWrap":"wrap"')
  expect(tree).toContain('"width":57')
  expect(tree).toContain('"columns":6,"rows":23')
  expect(tree).toContain('3. 縦長（tall.png）')
})

test('小さい画像は引き伸ばさない', async ($: any, on: any) => {
  expect(await draw($, on, ['/x/icon.png'])).toContain('"columns":8,"rows":4')
})

test('caption の大きな範囲は描く枚数までしか回さない', async ($: any, on: any) => {
  const started = Date.now()
  const tree = await draw($, on, ['/x/ok.png'], '1-100000000 枚目: X')
  expect(tree).toContain('1. X（ok.png）')
  expect(Date.now() - started).toBeLessThan(1000)
})

test('1 回の画素の合計が上限を超えた分は描かない', async ($: any, on: any) => {
  const tree = await draw($, on, Array.from({ length: 20 }, () => '/x/large.png'))
  // 4000×4000 = 1,600 万 px。6 枚で 9,600 万 px、7 枚目で 1 億 px を超える
  expect(tree.split('"type":"Image"').length - 1).toBe(6)
  expect(tree.split('1 回の画素の合計が上限を超えるので描きません').length - 1).toBe(14)
})

test('上限を超えた画像の後ろでも、収まる画像は描く', async ($: any, on: any) => {
  const tree = await draw($, on, [...Array.from({ length: 7 }, () => '/x/large.png'), '/x/icon.png'])
  expect(tree.split('"type":"Image"').length - 1).toBe(7)
  expect(tree.split('1 回の画素の合計が上限を超えるので描きません').length - 1).toBe(1)
  expect(tree).toContain('"columns":8,"rows":4')
})

type ConvertOptions = {
  /** 変換コマンド（rsvg-convert / sips の変換）が成功するか。`null` は起動できない */
  ok?: (argv: string[]) => boolean | null
  listed?: unknown[]
  scratchpadDir?: string
  /** sips -g が答える元の大きさ */
  dims?: [number, number]
}

/** 変換を伴う描画: 呼ばれたコマンドと、その結果の木を返す */
async function drawConverted($: any, on: any, file: string, opts: ConvertOptions = {}) {
  const { ok = () => true, listed = [], scratchpadDir, dims = [800, 400] } = opts
  const calls: string[][] = []
  const made = new Set<string>()
  const done = (exitCode: number, stdout = '') => ({ value: { exitCode, stdout, stderr: '' } })
  on('session.info', () => ({ value: { transcriptPath: '', scratchpadDir } }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: '/data' } }))
  on('fs.list', () => ({ value: listed }))
  on('process.run', (_: any, e: any) => {
    const argv: string[] = [...e.argv]
    calls.push(argv)
    if (argv[0] === 'mkdir' || argv[0] === 'rm') return done(0)
    if (argv[0] === 'mv') {
      made.add(argv[4]!)
      return done(0)
    }
    if (argv.includes('-g')) return done(0, `${argv.at(-1)}\n  pixelWidth: ${dims[0]}\n  pixelHeight: ${dims[1]}\n`)
    const pass = ok(argv)
    if (pass === null) throw new Error('spawn ENOENT')
    if (pass) made.add(argv[argv.indexOf(argv[0] === 'rsvg-convert' ? '-o' : '--out') + 1]!)
    return done(pass ? 0 : 1)
  })
  on('fs.exists', (_: any, e: any) => ({ value: made.has(e.path) }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 50_000, mtimeMs: 1, isLink: false } }))
  on('fs.read', () => ({ value: { base64: fakePng(800, 400) } }))
  const ui = await $.ui.mount({
    plugin: 'inline-images',
    surface: 'terminal',
    component: 'ToolResult',
    props: { tool: 'SendUserFile', tool_use_id: 't1', output: { attachments: [{ path: file, size: 1, isImage: true }] }, isErrored: false },
    viewport: { columns: 120, rows: 40, isFullscreen: true },
  })
  const tree = JSON.stringify(await ui.drawn())
  await ui.unmount()
  const converting = calls.filter(c => c[0] === 'rsvg-convert' || (c[0] === '/usr/bin/sips' && !c.includes('-g')))
  return {
    tree,
    calls: converting.map(c => c[0]),
    argvs: converting,
    removed: calls.filter(c => c[0] === 'rm').flatMap(c => c.slice(3)),
    outs: calls.filter(c => c[0] === 'mv').map(c => c[4]),
  }
}

test('WebP は sips で PNG にしてから描く', async ($: any, on: any) => {
  const { tree, calls } = await drawConverted($, on, '/x/photo.webp')
  expect(calls).toEqual(['/usr/bin/sips'])
  expect(tree).toContain('"source":{"png":')
  expect(tree).toContain('"columns":60,"rows":15')
})

test('長い辺が 960 px を超える画像だけ縮めて変換する', async ($: any, on: any) => {
  const big = await drawConverted($, on, '/x/photo.jpg', { dims: [4032, 3024] })
  expect(big.argvs[0]).toContain('-Z')
  expect(big.argvs[0]![big.argvs[0]!.indexOf('-Z') + 1]).toBe('960')
})

test('小さい画像は引き伸ばさずに変換する', async ($: any, on: any) => {
  const small = await drawConverted($, on, '/x/icon.jpg', { dims: [456, 120] })
  expect(small.argvs[0]).not.toContain('-Z')
})

test('SVG は rsvg-convert を先に使う', async ($: any, on: any) => {
  const { tree, calls } = await drawConverted($, on, '/x/diagram.svg')
  expect(calls).toEqual(['rsvg-convert'])
  expect(tree).toContain('"type":"Image"')
})

test('rsvg-convert が無ければ sips に回す', async ($: any, on: any) => {
  const { tree, calls } = await drawConverted($, on, '/x/diagram.svg', { ok: argv => (argv[0] === 'rsvg-convert' ? null : true) })
  expect(calls).toEqual(['rsvg-convert', '/usr/bin/sips'])
  expect(tree).toContain('"type":"Image"')
})

test('変換できなければ理由を出し、書きかけのファイルを消す', async ($: any, on: any) => {
  const { tree, removed } = await drawConverted($, on, '/x/broken.jpg', { ok: () => false })
  expect(tree).toContain('PNG に変換できませんでした（sips）')
  expect(tree).not.toContain('"type":"Image"')
  expect(removed[0]).toMatch(/\.tmp\.png$/)
})

test('変換するコマンドが無ければ、そう出す', async ($: any, on: any) => {
  const { tree } = await drawConverted($, on, '/x/photo.webp', { ok: () => null })
  expect(tree).toContain('PNG に変換するコマンドがありません（sips）')
})

test('変換は別名に書いてから出来上がりの名前に移す', async ($: any, on: any) => {
  const { argvs, outs } = await drawConverted($, on, '/x/photo.webp')
  expect(argvs[0]!.at(-1)).toMatch(/\.tmp\.png$/)
  expect(outs[0]).toMatch(/^\/data\/converted\/[0-9a-f]{16}\.png$/)
})

test('- で始まる相対パスはオプションと取り違えないように渡す', async ($: any, on: any) => {
  const { argvs } = await drawConverted($, on, '-h.jpg')
  expect(argvs[0]).toContain('./-h.jpg')
  expect(argvs[0]).not.toContain('-h.jpg')
})

test('画像でないファイルには触らない', async ($: any, on: any) => {
  const { tree, calls } = await drawConverted($, on, '/x/report.pdf')
  expect(calls).toEqual([])
  expect(tree).not.toContain('"type":"Image"')
})

test('変換した PNG は新しいものから 50 枚だけ残す', async ($: any, on: any) => {
  const listed = Array.from({ length: 53 }, (_, i) => ({ name: `${i.toString(16).padStart(16, '0')}.png`, kind: 'file', size: 1, mtimeMs: i, isLink: false }))
  const { removed } = await drawConverted($, on, '/x/photo.webp', { listed })
  expect(removed).toEqual([2, 1, 0].map(i => `/data/converted/${i.toString(16).padStart(16, '0')}.png`))
})

test('scratchpad があればそこに変換する', async ($: any, on: any) => {
  const { outs } = await drawConverted($, on, '/x/photo.webp', { scratchpadDir: '/scratch' })
  expect(outs[0]).toMatch(/^\/scratch\/inline-images\/[0-9a-f]{16}\.png$/)
})

test('呼び出しの行（ToolUse）には描かない（「●」より上に出てしまうため）', async ($: any) => {
  const ui = await $.ui.mount({
    plugin: 'inline-images',
    surface: 'terminal',
    component: 'ToolUse',
    props: { tool: 'SendUserFile', tool_use_id: 't1', input: { files: ['/x/ok.png'] }, isRunning: false, isErrored: false },
    viewport: { columns: 120, rows: 40, isFullscreen: true },
  })
  expect(JSON.stringify(await ui.drawn())).not.toContain('"type":"Image"')
  await ui.unmount()
})

test('結果の形が想定と違うときは、元の行のまま', async ($: any) => {
  const ui = await $.ui.mount({
    plugin: 'inline-images',
    surface: 'terminal',
    component: 'ToolResult',
    props: { tool: 'SendUserFile', tool_use_id: 't1', output: { attachments: [null, {}] }, isErrored: false },
    viewport: { columns: 120, rows: 40, isFullscreen: true },
  })
  const tree = JSON.stringify(await ui.drawn())
  expect(tree).not.toContain('"type":"Image"')
  expect(tree).not.toContain('inline-images:')
  await ui.unmount()
})

test('アプリ（mobile・desktop・vscode）では元の行のまま', async ($: any) => {
  for (const surface of ['mobile', 'desktop', 'vscode'] as const) {
    const ui = await $.ui.mount({
      plugin: 'inline-images',
      surface,
      component: 'ToolResult',
      props: { tool: 'SendUserFile', tool_use_id: 't1', output: { attachments: [{ path: '/x/ok.png', size: 1, isImage: true }] }, isErrored: false },
      viewport: { columns: 120, rows: 40, isFullscreen: true },
    })
    expect((await ui.drawn()).type).toBe('engine')
    await ui.unmount()
  }
})
