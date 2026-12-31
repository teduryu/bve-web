# BVE 5/6 完全再現 実装計画 & 全60項目 ID 台帳

本ドキュメントは、`bve-web`（PR #11 / MS5 完了時点）の BVE Trainsim 5 / 6 仕様および実データ（東急東横線・みなとみらい線＋東急9000系）監査で特定された **全60項目（Critical 12 / High 17 / Medium 17 / Low 14）** を、漏れ・リグレッションなく完遂するためのマスター計画および進捗台帳です。

## 運用ルール

1. **全項目一意ID管理**: すべての監査項目に `R-01..21`（路線・DirectX・3D）、`V-01..21`（車両物理・パネル）、`A-01..18`（音声・保安装置・操作）を付与し、10本のPR（PR #12〜#21）に 1 対 1 で割り当てる。
2. **依存順マージ**: パーサ層（データ生産側）→ シミュレーション／描画／音声層（消費側）の順に積み上げ、1PRあたりの変更範囲を限定する。
3. **毎PR 4段階検証ゲート**:
   - **Gate 1**: `npx tsc --noEmit` & `npm run build` エラーゼロ
   - **Gate 2**: 担当IDごとの Vitest 単体テスト追加 & 全テスト PASS
   - **Gate 3**: Golden Scenario（東急東横線・みなとみらい線 `23ゥ急行`＋東急9000系）ヘッドレス自動アサート
   - **Gate 4**: 実機4地点（渋谷地下・代官山地上・自由が丘分岐・みなとみらい地下）スモーク確認

---

## マイルストーン & PR ロードマップ

| MS | PR | テーマ | 担当ID | 状態 |
| :---: | :---: | :--- | :--- | :---: |
| **MS6** | **#12** | マップ環境イベント＆パーサ基盤 | `R-01, R-02, R-03, R-05, R-16, R-17, R-18, R-21` (8) | 完了 |
| **MS6** | **#13** | 運転台夜間ブレンド＆消失点・パネル完全化 | `V-01, V-02, V-05..08, V-14..16, V-18, V-19, V-21, R-14, R-20` (14) | 未着手 |
| **MS6** | **#14** | `PutBetween` 厳密化・GPUリーク・線形補間 | `R-04, R-11, R-12, R-15, R-19` (5) | 未着手 |
| **MS6** | **#15** | DirectX MSZIP/Shift-JIS・透過・`InstancedMesh` | `R-06..09, R-13` (5) | 未着手 |
| **MS7** | **#16** | 空気ブレーキ管（`ER`/`BP`/`SAP`）＆電空協調 | `V-03, V-04, V-10, V-11, V-13, V-17, V-20` (7) | 未着手 |
| **MS7** | **#17** | 粘着・空転再粘着・定速/抑速・運転台揺れ | `V-09, V-12` (2) | 未着手 |
| **MS8** | **#18** | 地上子・保安装置・DLLブリッジ・BVE5キー操作 | `A-03, A-04, A-09, A-10, A-17` (5) | 未着手 |
| **MS8** | **#19** | 駅停車・時刻表・AI列車挙動・シナリオ重み | `A-11..13, A-15, R-10` (5) | 未着手 |
| **MS9** | **#20** | 自車音響完全化（`[Ats]`・分岐器・補機・警笛） | `A-01, A-02, A-05, A-07, A-08, A-14, A-16, A-18` (8) | 未着手 |
| **MS9** | **#21** | 空間音響 `Sound3D`＆AI列車 `[sound3d]` | `A-06` (1) | 未着手 |

---

## 全60項目 ID 台帳

### 1. 路線パーサ・DirectX (.x)・線形・3D描画 (`R-01`〜`R-21`)

- [x] **R-01** [Critical / PR #12] `Background.Change` の背景スカイボックス描画（カメラ追従・世界方位固定・無フォグ・最背面）
- [x] **R-02** [Critical / PR #12] `Fog.Interpolate` 距離線形補間および `Legacy.Fog` 線形フォグ対応
- [x] **R-03** [Critical / PR #12] `Light.Direction` の適用および `Light.Ambient`/`Diffuse`/`Direction` の距離イベント化
- [ ] **R-04** [Critical / PR #14] `Structure.PutBetween` の非対称テーパ・中点・`flag=0` Y軸せん断修正＋アンロード時 `geometry.dispose()`
- [x] **R-05** [High / PR #12] `CabIlluminance.Set`/`Interpolate`・`JointNoise.Play`・`Adhesion.Change`・`Irregularity.Change` のマップ構文パース
- [ ] **R-06** [High / PR #15] マテリアル透過・`alphaTest`・`depthWrite`/`renderOrder`・BMPカラーキー透過の適正化
- [ ] **R-07** [High / PR #15] `InstancedMesh` 導入およびマテリアル重複排除によるドローコール最適化
- [ ] **R-08** [High / PR #15] `doubleSide: true` 全モデル強制の解除（背面カリング適正化）
- [ ] **R-09** [High / PR #15] MSZIP（`tzip`/`bzip`）の32KBスライディング辞書引き継ぎ＋バイナリ文字列の Shift-JIS フォールバック
- [ ] **R-10** [High / PR #19] AI `Train[]` の車両 `z` オフセット反映および進行方向向き計算修正
- [ ] **R-11** [Medium / PR #14] `Track[].X/Y/Cant.Interpolate` および `Track.Position` の `radius`・関数引数対応
- [ ] **R-12** [Medium / PR #14] `sampleTrackPose` の動的 `dStep` 化（急曲線・短区間精度向上）
- [ ] **R-13** [Medium / PR #15] `MeshVertexColors` の頂点アルファ `vc.a` 反映
- [ ] **R-14** [Medium / PR #13] `RouteViewer3D` の `viewPoint.z` 反映およびカメラ `near`/`far` 比最適化
- [ ] **R-15** [Medium / PR #14] `Repeater.interval` 0.5m下限緩和および `MAX_INSTANCES_PER_REPEATER` 無言打ち切り改善
- [x] **R-16** [Medium / PR #12] `evalStringOrRaw` の文字列結合式（`'prefix_' + $i` 等）評価対応
- [x] **R-17** [Medium / PR #12] マップヘッダのバージョン/`:encoding` 解析とヘッダ省略ファイルの安全読み込み
- [x] **R-18** [Low / PR #12] マップ式 `rand()` のシード決定性導入
- [ ] **R-19** [Low / PR #14] `Signal` 現示未一致時の安全なフォールバック改善
- [ ] **R-20** [Low / PR #13] `eyeY = 2.35` ハードコードの車両パラメータ連動化
- [x] **R-21** [Low / PR #12] 各種リストファイルヘッダの安全な判定・読み込み

### 2. 車両パーサ・走行物理・2D運転台パネル (`V-01`〜`V-21`)

- [ ] **V-01** [Critical / PR #13] `NighttimeImage` 読み込みと `CabIlluminance` に連動した昼夜ブレンド描画
- [ ] **V-02** [Critical / PR #13] `[This]` の `Center`/`Origin`/`Resolution`/`Perspective` に基づく消失点整合
- [ ] **V-03** [Critical / PR #16] 空気ブレーキ管（`ER`/`BP`/`SAP`）および `[BcServo]`・`[AirSupplement]` 物理モデル実装
- [ ] **V-04** [Critical / PR #16] `Brake/Force.csv` 電空協調ブレーキおよび拡張 `PerformanceCurve`（`Params.csv`, `ForceMax`, `CurrentMax`, `Current0`）対応
- [ ] **V-05** [High / PR #13] `PanelDigitalNumber` の負値対応・夜間画像・透過色対応
- [ ] **V-06** [High / PR #13] `[Needle]` の `StopPin`/`Backstop`/`Tilt` 実装および `NaturalFreq` 28 rad/s 上限撤廃
- [ ] **V-07** [High / PR #13] パネル `Subject` 変数追加（`hour`, `min`, `sec`, `ms`, `constspeed`, `holdingbrake`, 桁分解 `kmph100`/`10`/`1`, `sec10`/`1`）
- [ ] **V-08** [High / PR #13] `[Timetable]` パネルセクションのパースおよび描画
- [ ] **V-09** [High / PR #17] 粘着・空転再粘着・ジャーク制限・定速制御（`ConstantSpeedControl`）・抑速（`HoldingBrake`）・非対称応答遅延（`DelayUp`/`DelayDown`）
- [ ] **V-10** [Medium / PR #16] `brakePriority = false` 時の力行・ブレーキノッチ独立制御
- [ ] **V-11** [Medium / PR #16] `Brake/Current.csv` 存在時の `RegenerationLimit` 適用
- [ ] **V-12** [Medium / PR #17] `Irregularity` 連動の運転台左右揺れ・振動・加減速ピッチ
- [ ] **V-13** [Medium / PR #16] `Current.csv` の `#a/#b/#c` 対応およびブレーキ電流多列対応
- [ ] **V-14** [Medium / PR #13] `PanelDigitalGauge` の `Step` 離散化対応
- [ ] **V-15** [Low / PR #13] `[This]` と負レイヤ要素の描画順序適正化
- [ ] **V-16** [Low / PR #13] `panel.ts` の `#` インラインコメント除去
- [ ] **V-17** [Low / PR #16] `FirstCar` / `LoadCompensating` パラメータ適用
- [ ] **V-18** [Low / PR #13] BMP 透過カラーキーの厳密一致判定
- [ ] **V-19** [Low / PR #13] `[OneLeverCab]` と `[Cab]` セクションの区別
- [ ] **V-20** [Low / PR #16] 回転慣性係数・Davis 走行抵抗係数の車両パラメータ連動
- [ ] **V-21** [Low / PR #13] 車両ファイルヘッダのバージョン/`:encoding` 安全処理

### 3. 音声エンジン・保安装置 (`IPlugin`)・駅停車・操作系 (`A-01`〜`A-18`)

- [ ] **A-01** [Critical / PR #20] `[Ats]` サウンド dB 減衰（`-9999..-1` → `10^(cmd/2000)`）および非同期ループ停止競合の世代管理修正
- [ ] **A-02** [Critical / PR #20] `JointNoise`（`[Switch]` / `JointNoise.Play` 分岐器通過音）実装
- [ ] **A-03** [Critical / PR #18] `Beacon.Put` の負の相対閉塞・距離クランプ修正および `ATC`/`ATS-P` モードでの地上子処理
- [ ] **A-04** [Critical / PR #18] `WsSafetyPlugin` 初回接続時ブレーキ緩解バグ修正・再接続状態復元・HUD同期・遅延対策
- [ ] **A-05** [High / PR #20] `MotorNoise` の下限ステップ撤廃（連続ゲイン）・ブレーキ音独立・`playbackRate` 上限緩和
- [ ] **A-06** [High / PR #21] `Sound3D` 3列目基準距離・ドップラー効果および AI 列車 `[sound3d]` ブロック解析・再生
- [ ] **A-07** [High / PR #20] `Brake` BC圧強弱判定・`[Others]`・`[AirSpring]`・`[Breaker]` パース＆`Compressor` 連結再生
- [ ] **A-08** [High / PR #20] 警笛の押下中ループ＋離鍵リリース再生および `hornBlow()` プラグイン通知
- [ ] **A-09** [High / PR #18] `ATS-SN` リセット（`Home`）の停車・ブレーキ位置インターロック実装
- [ ] **A-10** [High / PR #18] BVE5 準拠キーボード配列（`Space`=`AtsKey.S`, `2`–`0`=`D..L`, `F1`–`F4`）・`keyUp` 転送・Gamepad/マスコン対応
- [ ] **A-11** [Medium / PR #19] `Station List` の `signalFlag`（出発赤信号抑止）・`alightingTime`・`passengers`・`doorReopen`・`stuckInDoor` 活用
- [ ] **A-12** [Medium / PR #19] `StationController` の時刻表準拠停車時間（8秒上限撤廃）およびドア制御適正化
- [ ] **A-13** [Medium / PR #19] `AiTrainManager` の時刻ベース起動・正確な停車時間・発進加速モデル
- [ ] **A-14** [Medium / PR #20] ドア開閉音の左右ステレオ定位（`doorSide` 連動）
- [ ] **A-15** [Medium / PR #19] シナリオファイルの重み付きランダム選択（`*weight |`）対応
- [ ] **A-16** [Low / PR #20] `RollingNoise`/`FlangeNoise` 切替時の非同期デコード無音・クリック防止
- [ ] **A-17** [Low / PR #18] `StandardSafetyPlugin` の東急固有ランプ番号分離と汎用パネル状態管理
- [ ] **A-18** [Low / PR #20] 低速後退時の `Sound.Play` トリガ対応
