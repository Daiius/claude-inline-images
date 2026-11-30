# claude-inline-images

Claude Code が `SendUserFile` で送った PNG を、**端末の会話の中に画像として描く** mod（関数の hook の plugin）。

Claude アプリは `SendUserFile` の画像を自前で表示するが、端末ではそうならない。そこで、呼び出しの行のすぐ下に画像を並べる。

> 開発中です。描き方や対応する端末は、自分で使いながら調整しています。

## しくみ

本体は [`hooks/register.tsx`](./hooks/register.tsx) の 1 ファイル。

1. `ui.render` の hook で、`SendUserFile` の `ToolUse` の行だけを受け取る
2. `await next(e)` で元の行をそのまま得る
3. 送られた PNG を `$.fs` で読み、IHDR から幅と高さを取る
4. 元の行の下に `Image` を並べた木を返す

端末（`e.surface === 'terminal'`）以外では、元の行をそのまま返す。

## 描き方

- caption の「N 枚目: 見出し」（「1-2 枚目: …」も可）を、その画像の上に太字の見出しとして出す。無ければファイル名
- 1 枚あたり 40 セル以上取れるなら横に並べ、取れなければ縦に並べる
- 縦横比を保ち、幅は 60 セルかペインの幅まで、高さは見出しを含めて端末の行数の 60%（40 行まで）
- 元より大きくは描かない（1 セルを 8×16 px とみなす）

## 描けるところ

Claude Code の `Image` が描ける端末だけ。描けない端末では `[画像] …` の文字になる。

- kitty の画像の方式を持つ端末（Ghostty・kitty）。classic 表示でも fullscreen でも描ける
- iTerm2 3.5 以降は fullscreen のときだけ（ただし tmux の中では描き直しで消えた）
- tmux の中では `allow-passthrough` と `focus-events` が on であること
- ssh 越しの Ghostty では、ssh 先に `xterm-ghostty` の terminfo が要る（Mac から `infocmp -x xterm-ghostty | ssh <host> -- tic -x -`）
- Claude Code は起動時に端末を見分ける。端末を替えたら Claude Code を起動し直す

`SendUserFile` が使えないセッションでは何もしない。

## 守りと、踏んだ落とし穴

- 読む前に `stat` で確かめ、ふつうのファイルで 2 MiB 以下のものだけ読む（パイプやデバイスは読まない）
- 辺が 4096 px を超える画像は描かない。エンジンが受け付けず、**その回の描画ごと捨てる**ため（縦に長いページ全体のスクショは当たりうる）
- 端末は**縮めても元の大きさで展開する**ので、1 回の合計は 1 億 px まで。超えた分は描かない
- 1 回に 20 枚まで。キャッシュはパス・更新時刻・大きさを鍵に 24 件
- caption の「1-100000000 枚目」のような大きな範囲は、描く枚数までしか回さない
- 描けないものは理由を 1 行で出す

## 試すなら

```bash
git clone https://github.com/Daiius/claude-inline-images.git
claude --plugin-dir ./claude-inline-images
```

## 開発

- テスト: `claude plugin test .`（fs はテストで差し込む）
- 検査: `claude plugin validate .`
- 型: `tsconfig.json` が指す `.claude-plugin/types/` は、読み込んだときにエンジンが書く
- いつも読ませるなら、`~/.claude/settings.json` の `env` の `CLAUDE_CODE_PLUGIN_DIRS` にこのフォルダを書く

## ライセンス

[MIT](./LICENSE)
