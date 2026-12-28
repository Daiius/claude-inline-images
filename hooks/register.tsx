import type { Register } from 'claude-code'

// SendUserFile で送った画像を、端末の会話の中のその結果の行（「● caption」とファイル名の並び）の下に描く。
// 呼び出しの行（ToolUse）の下に描くと「●」より上に出て、「●」へ飛ぶ操作（tmux の copy mode など）で見失う。
// 端末（terminal）だけ: アプリは SendUserFile を自前で表示するので触らない。

const MAX_BYTES = 2 * 1024 * 1024
// エンジンは辺が 4096 px を超える PNG を受け付けない（描く木ごと捨てる）。1 枚は 4096² ≒ 1,680 万 px（RGBA で 67 MB）まで
const MAX_SIDE = 4096
// 縮めて描いても端末は元の大きさで展開する。1 回の描画の合計はこの画素まで（≒ 400 MB。超えた分は描かない）
const MAX_TOTAL_PIXELS = 100_000_000
const MAX_IMAGES = 20
const MAX_COLUMNS = 60
const MAX_ROWS = 40
// 1 枚の高さは端末の行数のこの割合まで（見出しの 1 行を含む）
const ROWS_RATIO = 0.6
// 横に並べるのは 1 枚あたりこの幅が取れるときだけ（狭いと文字が読めない）
const MIN_TILE_COLUMNS = 40
const GAP = 2
// 1 セルのおよその画素（引き伸ばさないための目安。実際はフォント次第）
const CELL_PX_W = 8
const CELL_PX_H = 16
const CACHE_ENTRIES = 24
// 端末の Image は PNG（か生の画素）しか受け付けないので、ほかは sips / rsvg-convert で PNG にしてから描く
const IMAGE_EXT = /\.(png|webp|jpe?g|gif|heic|svg)$/i
// 変換する画像の長い辺の上限（描く幅 60 セル ≒ 480 px の倍）。写真をそのまま PNG にすると 2 MiB を超えるため縮める
const CONVERT_SIDE = 960
const CONVERT_TIMEOUT_MS = 15_000
// 変換した PNG は新しいものからこの数だけ残す
const KEEP_CONVERTED = 50

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** base64 の先頭だけを数バイトに戻す（PNG の IHDR から幅と高さを読むため） */
function headBytes(base64: string, count: number): number[] {
  const out: number[] = []
  for (let i = 0; out.length < count && i + 3 < base64.length; i += 4) {
    const n = (B64.indexOf(base64.charAt(i)) << 18) | (B64.indexOf(base64.charAt(i + 1)) << 12) | (B64.indexOf(base64.charAt(i + 2)) << 6) | B64.indexOf(base64.charAt(i + 3))
    out.push((n >> 16) & 255, (n >> 8) & 255, n & 255)
  }
  return out
}

function pngSize(base64: string): { width: number; height: number } | null {
  const b = headBytes(base64, 24)
  if (b[0] !== 0x89 || b[1] !== 0x50) return null
  const at = (o: number) => b[o] ?? 0
  const u32 = (o: number) => ((at(o) << 24) | (at(o + 1) << 16) | (at(o + 2) << 8) | at(o + 3)) >>> 0
  return { width: u32(16), height: u32(20) }
}

type Loaded = { source: { png: string }; width: number; height: number } | { error: string }
// 鍵はパス・更新時刻・大きさ（同じパスに上書きされたら読み直す）。古いものから捨てる
const cache = new Map<string, Promise<Loaded>>()

const mib = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MiB`

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- $ の型を引き回さない
async function load($: any, path: string): Promise<Loaded> {
  let st: { kind: string; size: number; mtimeMs: number }
  try {
    st = await $.fs.stat(path)
  } catch (err) {
    return { error: `読めません: ${String(err).slice(0, 80)}` }
  }
  // 読む前に確かめる（パイプやデバイスを読みに行かない・大きいファイルを読み込まない）
  if (st.kind !== 'file') return { error: 'ふつうのファイルではないので描きません' }
  if (st.size > MAX_BYTES) return { error: `${mib(st.size)} あり、${mib(MAX_BYTES)} を超えるので描きません` }
  const key = `${path}\0${st.mtimeMs}\0${st.size}`
  let hit = cache.get(key)
  if (hit) {
    cache.delete(key)
  } else {
    hit = (async (): Promise<Loaded> => {
      try {
        // 確かめた後に大きくなっていても、決めた大きさまでしか読まない
        if (!/\.png$/i.test(path)) return await convert($, path, key)
        const { base64 } = await $.fs.read(path, { as: 'bytes', length: MAX_BYTES })
        const size = pngSize(base64)
        if (!size) return { error: '中身が PNG ではないので描きません' }
        return checked({ png: base64 }, size)
      } catch (err) {
        return { error: `読めません: ${String(err).slice(0, 80)}` }
      }
    })()
  }
  cache.set(key, hit)
  while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value as string)
  return hit
}

function checked(source: { png: string }, size: { width: number; height: number }): Loaded {
  if (size.width < 1 || size.height < 1 || size.width > MAX_SIDE || size.height > MAX_SIDE)
    return { error: `${size.width}×${size.height} px で、辺が ${MAX_SIDE} px を超えるので描きません` }
  return { source, ...size }
}

/** FNV-1a を種違いで 2 回（64 bit）。変換した PNG のファイル名にするだけ */
function hashOf(text: string): string {
  return [0x811c9dc5, 0x050c5d1f]
    .map(seed => {
      let h = seed
      for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
      return (h >>> 0).toString(16).padStart(8, '0')
    })
    .join('')
}

/** sips -Z は小さい画像も引き伸ばすので、上限を超えるときだけ縮める */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- $ の型を引き回さない
async function sipsArgv($: any, path: string, out: string): Promise<string[]> {
  const base = ['/usr/bin/sips', '-s', 'format', 'png']
  const r = await $.process.run(['/usr/bin/sips', '-g', 'pixelWidth', '-g', 'pixelHeight', path], { timeoutMs: CONVERT_TIMEOUT_MS }).catch(() => null)
  const side = Math.max(...[...String(r?.stdout ?? '').matchAll(/pixel(?:Width|Height):\s*(\d+)/g)].map(m => Number(m[1])), 0)
  return [...base, ...(side > CONVERT_SIDE ? ['-Z', String(CONVERT_SIDE)] : []), path, '--out', out]
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- $ の型を引き回さない
async function prune($: any, dir: string): Promise<void> {
  const entries = ((await $.fs.list(dir)) as { name: string; kind: string; mtimeMs: number }[])
    .filter(f => f.kind === 'file' && /^[0-9a-f]{16}\.png$/.test(f.name))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  const old = entries.slice(KEEP_CONVERTED).map(f => `${dir}/${f.name}`)
  if (old.length > 0) await $.process.run(['rm', '-f', '--', ...old])
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- $ の型を引き回さない
async function convert($: any, file: string, key: string): Promise<Loaded> {
  // `-` で始まる相対パスをコマンドがオプションと取り違えないように
  const path = file.startsWith('/') ? file : `./${file}`
  // scratchpad はセッションの片付けで消える。無いセッションでは plugin のデータフォルダに置き、prune で数を抑える
  const { scratchpadDir } = await $.session.info()
  const dir = scratchpadDir ? `${scratchpadDir}/inline-images` : `${(await $.process.hookEnv()).CLAUDE_PLUGIN_DATA}/converted`
  const out = `${dir}/${hashOf(key)}.png`
  if (!(await $.fs.exists(out))) {
    await $.process.run(['mkdir', '-p', dir])
    // 途中で止まった変換の残りを、次の回に出来上がりと取り違えないよう、別名に書いてから移す
    const tmp = `${out}.${Date.now().toString(36)}.tmp.png`
    const isSvg = /\.svg$/i.test(path)
    // sips も SVG を読めるが、文字や細い線は rsvg-convert の方が正しく描ける。無ければ sips に回す
    const tries: (() => Promise<string[]>)[] = [
      ...(isSvg ? [async () => ['rsvg-convert', '-w', String(CONVERT_SIDE), '-f', 'png', '-o', tmp, path]] : []),
      () => sipsArgv($, path, tmp),
    ]
    const names = [...(isSvg ? ['rsvg-convert'] : []), 'sips']
    let done = false
    let started = false
    for (const argvOf of tries) {
      const r = await $.process.run(await argvOf(), { timeoutMs: CONVERT_TIMEOUT_MS }).catch(() => null)
      if (r && r.exitCode !== 127) started = true
      if (r?.exitCode === 0 && (await $.fs.exists(tmp))) {
        done = (await $.process.run(['mv', '-f', '--', tmp, out]).catch(() => null))?.exitCode === 0
        if (done) break
      }
    }
    if (!done) {
      await $.process.run(['rm', '-f', '--', tmp]).catch(() => null)
      return { error: started ? `PNG に変換できませんでした（${names.join(' / ')}）` : `PNG に変換するコマンドがありません（${names.join(' / ')}）` }
    }
    await prune($, dir).catch(() => {})
  }
  const { size: bytes } = await $.fs.stat(out)
  if (bytes > MAX_BYTES) return { error: `PNG にすると ${mib(bytes)} あり、${mib(MAX_BYTES)} を超えるので描きません` }
  const { base64 } = await $.fs.read(out, { as: 'bytes', length: MAX_BYTES })
  const size = pngSize(base64)
  if (!size) return { error: '変換した結果が PNG になっていません' }
  return checked({ png: base64 }, size)
}

/** 縦横比を保ったまま、幅と高さの上限に収まるセルの数（セルはおよそ縦長 1:2）。元より大きくは描かない */
function cellsOf(width: number, height: number, maxColumns: number, rowLimit: number): { columns: number; rows: number } {
  let columns = Math.max(1, Math.min(maxColumns, Math.ceil(width / CELL_PX_W)))
  let rows = Math.round((columns * height) / width / 2)
  const maxRows = Math.max(1, Math.min(rowLimit, Math.ceil(height / CELL_PX_H)))
  if (rows > maxRows) {
    rows = maxRows
    columns = Math.max(1, Math.min(columns, Math.round((rows * 2 * width) / height)))
  }
  return { columns, rows: Math.max(1, rows) }
}

/** caption の「N 枚目: 見出し」を拾う（「1-2 枚目」は両方に付ける）。無ければファイル名 */
function titlesOf(caption: unknown, paths: string[]): string[] {
  const found = new Map<number, string>()
  if (typeof caption === 'string') {
    for (const m of caption.matchAll(/(\d+)(?:\s*[-〜~]\s*(\d+))?\s*枚目\s*[:：]?\s*([^、,，\n]+)/g)) {
      const from = Number(m[1])
      const to = m[2] ? Number(m[2]) : from
      // 描く枚数より先は使わない（大きな範囲を書かれても回さない）
      for (let n = Math.max(1, from); n <= Math.min(to, paths.length); n++) if (!found.has(n)) found.set(n, m[3]!.trim())
    }
  }
  return paths.map((p, i) => {
    const name = p.split('/').pop() ?? p
    const t = found.get(i + 1)
    return t ? `${i + 1}. ${t}（${name}）` : `${i + 1}. ${name}`
  })
}

export const register: Register = on => {
  // surface も条件に入れる: 外すとアプリの描画でも呼ばれ、元の行を返すだけでもアプリ自前の画像と二重に見えうる
  on('ui.render', { surface: 'terminal', component: 'ToolResult', props: { tool: 'SendUserFile' } }, async ($, e, next) => {
    const row = await next(e)
    if (e.props.isErrored) return row
    const output = e.props.output as { attachments?: unknown; caption?: unknown } | undefined
    const files = Array.isArray(output?.attachments) ? output.attachments.map(a => (a as { path?: unknown } | null)?.path) : []
    const images = files.filter((f): f is string => typeof f === 'string' && IMAGE_EXT.test(f))
    if (images.length === 0) return row
    const paths = images.slice(0, MAX_IMAGES)
    const { Box, Text, Image } = $.ui.resolve(e) as any
    try {
    let total = 0
    const loaded = (await Promise.all(paths.map(p => load($, p)))).map((img): Loaded => {
      if ('error' in img) return img
      // 描くものだけを数える（超えた画像は足さず、後ろの収まる画像は描く）
      const px = img.width * img.height
      if (total + px > MAX_TOTAL_PIXELS) return { error: '1 回の画素の合計が上限を超えるので描きません' }
      total += px
      return img
    })
    const width = Math.max(8, (e.viewport?.columns ?? 80) - 4)
    const titles = titlesOf(output?.caption, paths)
    const shown = loaded.flatMap((img, i) => ('error' in img ? [] : [{ img, i }]))
    // 幅が足りれば横に並べる（1 段に何枚か）。足りなければ 1 枚ずつ縦に
    const perRow = Math.max(1, Math.min(shown.length, Math.floor((width + GAP) / (MIN_TILE_COLUMNS + GAP))))
    const tile = Math.min(MAX_COLUMNS, Math.floor((width - GAP * (perRow - 1)) / perRow))
    // 行数が分からないとき（測る前）は今までの上限
    const rowLimit = Math.max(4, Math.min(MAX_ROWS, Math.floor((e.viewport?.rows ?? MAX_ROWS / ROWS_RATIO) * ROWS_RATIO) - 1))
    const tiles = shown.map(({ img, i }) => {
      const { columns, rows } = cellsOf(img.width, img.height, tile, rowLimit)
      return (
        <Box key={`t${i}`} flexDirection="column" width={tile}>
          <Text bold wrap="truncate-end">{titles[i]}</Text>
          <Image key={`i${i}`} source={img.source} columns={columns} rows={rows} alt={`[画像] ${titles[i]}`} />
        </Box>
      )
    })
    const parts = [
      <Box key="grid" flexDirection="row" flexWrap="wrap" columnGap={GAP} rowGap={1}>
        {tiles}
      </Box>,
      ...loaded.flatMap((img, i) =>
        'error' in img ? [<Text key={`e${i}`} dimColor>{`${titles[i]}: ${img.error}`}</Text>] : [],
      ),
    ]
    // 子に false / null を混ぜない（描く木として受け付けられないことがある）
    if (images.length > paths.length)
      parts.push(<Text key="more" dimColor>{`ほか ${images.length - paths.length} 枚は描きません（1 回に ${MAX_IMAGES} 枚まで）`}</Text>)
    return (
      <Box flexDirection="column">
        {row}
        {parts}
      </Box>
    )
    } catch (err) {
      return (
        <Box flexDirection="column">
          {row}
          <Text dimColor>{`inline-images: 描けませんでした（${String(err).slice(0, 120)}）`}</Text>
        </Box>
      )
    }
  })
}
