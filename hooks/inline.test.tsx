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
    component: 'ToolUse',
    props: { tool: 'SendUserFile', tool_use_id: 't1', input: { files, caption }, isRunning: false, isErrored: false },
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
