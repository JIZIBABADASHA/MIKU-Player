'use strict';
/* De-Asspy: its card in MIKU's DSP panel (MikuExt dspPanel). The stage runs after MIKU's channel tools, before
 * the volume and the limiter; its settings are the module's own (ext.prodsp.get / set). */
(() => {
  // the virtual speakers' settings (情境): the speakers' angle, the room's size and how much of it is heard
  const SPACE_PRESETS = [{ name: '自然', angle: 30, room: 0.2, amount: 0.3 }, { name: '近場', angle: 30, room: 0, amount: 0.12 },
    { name: '客廳', angle: 30, room: 0.5, amount: 0.45 }, { name: '寬闊', angle: 40, room: 0.8, amount: 0.55 }];
  const TR = {
    en: {
      '線性相位 EQ': 'Linear-phase EQ', '分聲道 EQ': 'Per-channel EQ', 'IR 摺積': 'IR convolution', '多頻段壓縮': 'Multiband compressor',
      '線性相位': 'Linear phase', 'M / S 聲道的 {0} 段': '{0} M / S bands', '傾斜 {0} 段': '{0} tilt bands', '不是 12 dB/oct 的高低通 {0} 段': '{0} high / low pass bands not at 12 dB/oct', '不改變相位，但聲音會晚約 {0} ms 出來。分聲道、陷波這些頻段仍是一般的（最小相位）。': 'No phase change, but the sound comes about {0} ms later. Per-channel, notch and similar bands stay ordinary (minimum phase).',
      '把上面參數等化器的曲線改用線性相位 FIR 執行：不改變相位，但聲音會晚一點出來（約 {0} ms）。': 'Runs the parametric EQ above as a linear-phase FIR: no phase change, but the sound comes a little later (about {0} ms).',
      '每一段只作用在一個聲道：左、右、中央（M）或兩側（S）。': 'Each band works on one channel only: left, right, mid (M) or side (S).',
      '新增頻段': 'Add band', '匯入 REW / Equalizer APO': 'Import REW / Equalizer APO', '刪除': 'Remove',
      '用脈衝響應（.wav）模擬房間、喇叭或耳機的聲音，或做校正。': 'Uses an impulse response (.wav) to model or correct a room, speakers or headphones.',
      '選擇檔案': 'Choose file', '未選擇': 'None chosen', '增益': 'Gain', '低 / 中分頻': 'Low / mid crossover', '中 / 高分頻': 'Mid / high crossover',
      '起始': 'Attack', '釋放': 'Release', '低頻': 'Low', '中頻': 'Mid', '高頻': 'High', '門檻': 'Threshold', '比例': 'Ratio', '補償': 'Makeup',
      '低、中、高三段各自壓縮，控制動態而不讓整體一起忽大忽小。': 'Compresses low, mid and high separately: tames dynamics without the whole mix pumping.',
      '自動防削波': 'Automatic clipping protection', '延遲 {0} ms': 'Delay {0} ms', '頻率': 'Frequency', '類型': 'Type', '聲道': 'Channel',
      '分聲道 EQ · {0} 段': 'Per-channel EQ · {0} bands', '沒有找到濾波器': 'No filters found', '已匯入 {0} 段': 'Imported {0} bands',
      '虛擬喇叭': 'Virtual speakers',
      'EQ · {0} 段': 'EQ · {0} bands',
      '進階 {0} 段': 'advanced: {0} bands',
      '每一段可以作用在兩聲道、單一聲道、中央（M）或兩側（S），各有自己的顏色和曲線。': 'Each band works on both channels, one channel, the mid (M) or the sides (S), with its own colour and curve.',
      '兩組設定，一鍵切換比較': 'Two sets: switch to compare',
      '把目前這組複製到另一組': 'Copy this set to the other one',
      '複製到 B': 'Copy to B',
      '複製到 A': 'Copy to A',
      '拖曳圓點調整頻率和增益，滾輪調 Q（高低通調斜率），空白處點兩下新增頻段。': 'Drag a dot for frequency and gain, scroll for Q (slope on low / high pass), double-click empty space to add a band.',
      '陷波': 'Notch',
      '帶通': 'Band-pass',
      '傾斜': 'Tilt',
      '還沒有頻段。按「+」或在圖上點兩下新增。': 'No bands yet. Press + or double-click the graph.',
      '按住只聽這一段影響的頻率範圍，放開就回來': 'Hold to hear only the range this band works on; let go to return',
      '按住單獨聽': 'Hold to solo',
      '頻段 {0}': 'Band {0}',
      'L+R：兩聲道；M：中央（人聲、低音）；S：兩側（空間感）': 'L+R: both channels; M: the middle (vocals, bass); S: the sides (space)',
      '斜率': 'Slope',
      '數值越大，影響的頻率範圍越窄': 'Higher: a narrower range',
      '峰值': 'Peak',
      '低架': 'Low shelf',
      '高架': 'High shelf',
      '低通': 'Low pass',
      '高通': 'High pass',
      '延遲 {0} ms（播放時間和歌詞已扣除）': 'Delay {0} ms (taken off the playback time and lyrics)',
      'De-Asspy 核心沒有載入。': 'The De-Asspy core is not loaded.', '目前的輸出方式（Web Audio）沒有 De-Asspy 的 WebAssembly 版本，它不會作用。': 'The way MIKU plays now (Web Audio) has no WebAssembly build of De-Asspy, so it does nothing.',
      'De-Asspy 總開關關著。': 'De-Asspy is switched off.',
      '延遲約 {0} ms': 'About {0} ms delay',
      '上面的參數等化器關著或沒有頻段，線性相位沒有東西可做。': 'The parametric EQ above is off or has no bands, so there is nothing to run in linear phase.',
      '{0} 段': '{0} bands',
      '還沒有作用中的頻段。': 'No band is active yet.',
      'IR 摺積：{0}': 'IR convolution: {0}',
      '增益 {0}': 'Gain {0}',
      '還沒選擇 IR 檔。': 'No IR file chosen yet.',
      'De-Asspy 的處理讓聲音變大時，自動壓低以免削波。': 'When De-Asspy makes the sound louder, it is lowered automatically so it does not clip.',
      '戴耳機時，讓聲音像從你面前的兩支喇叭傳來：空間變大，人聲仍在正中央、音色不變。': 'On headphones, the sound comes from two speakers in front of you: more space, the voice stays centred and the tone unchanged.',
      '頭型': 'Head',
      '幫我挑': 'Pick for me',
      '匯入 SOFA': 'Import SOFA',
      '喇叭角度': 'Speaker angle',
      '房間大小': 'Room size',
      '空間感': 'Spaciousness',
      '頭圍': 'Head size',
      '音色': 'Tone',
      '保留原音色': 'Keep the original tone',
      '真實喇叭': 'Real speakers',
      '小': 'Small',
      '中': 'Medium',
      '大': 'Large',
      '只有喇叭': 'Speakers only',
      '情境': 'Setting', '自然': 'Natural', '近場': 'Near-field', '客廳': 'Living room', '寬闊': 'Spacious', '自訂': 'Custom', '細調': 'Fine-tune',
      '先選一個情境，再用「空間感」調多少；其他的在「細調」裡。': 'Pick a setting, then set how much with Spaciousness; the rest is under Fine-tune.',
      '用 iPhone 掃描自己的頭型？': 'Scan your own head with an iPhone?',
      '刪除這個頭型': 'Remove this head',
      '已匯入 {0}（{1} 個方向）': 'Imported {0} ({1} directions)',
      '匯入失敗：{0}': 'Import failed: {0}',
      '虛擬喇叭 · {0}': 'Virtual speakers · {0}',
      '挑一個最像在你面前的頭型': 'Find the head that sounds most in front of you',
      '播放一首熟悉、人聲清楚的歌，戴上耳機。每一回合切換 A 和 B 聽聽看，選人聲比較像在你面前、在頭外面、聽起來自然的那個。': 'Play a song you know well with a clear voice, on headphones. Each round, switch between A and B and pick the one where the voice sounds more in front of you, outside your head, and natural.',
      '第 {0} / {1} 回合': 'Round {0} / {1}',
      '聽 A': 'Play A',
      '聽 B': 'Play B',
      'A 比較好': 'A is better',
      'B 比較好': 'B is better',
      '差不多': 'About the same',
      '最適合你的是：{0}': 'Your best match: {0}',
      '套用': 'Apply',
      '還原': 'Undo',
      '換歌或換輸出了，已還原原本的設定': 'The song or output changed, so your previous settings are back',
      '取消': 'Cancel',
      'iPhone 掃描頭型（進階）': 'Scan your head with an iPhone (advanced)',
      '1. 用有 Face ID 的 iPhone 和 3D 掃描 App 掃你的頭和兩邊耳朵，匯出 3D 網格（OBJ 或 STL）。耳朵的細節要清楚。': '1. With a Face ID iPhone and a 3D scanning app, scan your head and both ears and export a 3D mesh (OBJ or STL). The ears need clear detail.',
      '2. 在電腦上用開源的 Mesh2HRTF 做聲學模擬，算出 SOFA 檔（要跑好幾個小時）。': '2. On a computer, run the open-source Mesh2HRTF acoustic simulation to compute a SOFA file (takes several hours).',
      '3. 回到這裡按「匯入 SOFA」。': '3. Come back here and press "Import SOFA".',
      '提醒：手機掃描的耳廓細節常常不夠，前後方向反而可能更容易混淆。多數人用內建頭型配合「幫我挑」就很準。': 'Note: phone scans often miss the ear\'s fine detail, which can make front and back easier to confuse. For most people a built-in head chosen with "Pick for me" works well.',
      '知道了': 'Got it',
    },
    'zh-Hans': {
      '線性相位 EQ': '线性相位 EQ', '分聲道 EQ': '分声道 EQ', 'IR 摺積': 'IR 卷积', '多頻段壓縮': '多频段压缩',
      '線性相位': '线性相位', 'M / S 聲道的 {0} 段': 'M / S 声道的 {0} 段', '傾斜 {0} 段': '倾斜 {0} 段', '不是 12 dB/oct 的高低通 {0} 段': '不是 12 dB/oct 的高低通 {0} 段', '不改變相位，但聲音會晚約 {0} ms 出來。分聲道、陷波這些頻段仍是一般的（最小相位）。': '不改变相位，但声音会晚约 {0} ms 出来。分声道、陷波这些频段仍是一般的（最小相位）。',
      '把上面參數等化器的曲線改用線性相位 FIR 執行：不改變相位，但聲音會晚一點出來（約 {0} ms）。': '把上面参数均衡器的曲线改用线性相位 FIR 执行：不改变相位，但声音会晚一点出来（约 {0} ms）。',
      '每一段只作用在一個聲道：左、右、中央（M）或兩側（S）。': '每一段只作用在一个声道：左、右、中央（M）或两侧（S）。',
      '新增頻段': '新增频段', '匯入 REW / Equalizer APO': '导入 REW / Equalizer APO', '刪除': '删除',
      '用脈衝響應（.wav）模擬房間、喇叭或耳機的聲音，或做校正。': '用脉冲响应（.wav）模拟房间、音箱或耳机的声音，或做校正。',
      '選擇檔案': '选择文件', '未選擇': '未选择', '增益': '增益', '低 / 中分頻': '低 / 中分频', '中 / 高分頻': '中 / 高分频',
      '起始': '起始', '釋放': '释放', '低頻': '低频', '中頻': '中频', '高頻': '高频', '門檻': '阈值', '比例': '比例', '補償': '补偿',
      '低、中、高三段各自壓縮，控制動態而不讓整體一起忽大忽小。': '低、中、高三段各自压缩，控制动态而不让整体一起忽大忽小。',
      '自動防削波': '自动防削波', '延遲 {0} ms': '延迟 {0} ms', '頻率': '频率', '類型': '类型', '聲道': '声道',
      '分聲道 EQ · {0} 段': '分声道 EQ · {0} 段', '沒有找到濾波器': '没有找到滤波器', '已匯入 {0} 段': '已导入 {0} 段',
      '虛擬喇叭': '虚拟音箱',
      '每一段可以作用在兩聲道、單一聲道、中央（M）或兩側（S），各有自己的顏色和曲線。': '每一段可以作用在两声道、单一声道、中央（M）或两侧（S），各有自己的颜色和曲线。',
      '兩組設定，一鍵切換比較': '两组设置，一键切换比较',
      '把目前這組複製到另一組': '把当前这组复制到另一组',
      '複製到 B': '复制到 B',
      '複製到 A': '复制到 A',
      '拖曳圓點調整頻率和增益，滾輪調 Q（高低通調斜率），空白處點兩下新增頻段。': '拖动圆点调整频率和增益，滚轮调 Q（高低通调斜率），空白处双击新增频段。',
      '陷波': '陷波',
      '帶通': '带通',
      '傾斜': '倾斜',
      '還沒有頻段。按「+」或在圖上點兩下新增。': '还没有频段。按“+”或在图上双击新增。',
      '按住只聽這一段影響的頻率範圍，放開就回來': '按住只听这一段影响的频率范围，放开就回来',
      '按住單獨聽': '按住单独听',
      '頻段 {0}': '频段 {0}',
      'L+R：兩聲道；M：中央（人聲、低音）；S：兩側（空間感）': 'L+R：两声道；M：中央（人声、低音）；S：两侧（空间感）',
      '斜率': '斜率',
      '數值越大，影響的頻率範圍越窄': '数值越大，影响的频率范围越窄',
      '峰值': '峰值',
      '低架': '低架',
      '高架': '高架',
      '低通': '低通',
      '高通': '高通',
      '延遲 {0} ms（播放時間和歌詞已扣除）': '延迟 {0} ms（播放时间和歌词已扣除）',
      '進階 {0} 段': '进阶 {0} 段',
      'De-Asspy 核心沒有載入。': 'De-Asspy 核心没有加载。', '目前的輸出方式（Web Audio）沒有 De-Asspy 的 WebAssembly 版本，它不會作用。': '当前的输出方式（Web Audio）没有 De-Asspy 的 WebAssembly 版本，它不会起作用。',
      'De-Asspy 總開關關著。': 'De-Asspy 总开关关着。',
      '延遲約 {0} ms': '延迟约 {0} ms',
      '上面的參數等化器關著或沒有頻段，線性相位沒有東西可做。': '上面的参数均衡器关着或没有频段，线性相位没有东西可做。',
      '{0} 段': '{0} 段',
      '還沒有作用中的頻段。': '还没有作用中的频段。',
      'IR 摺積：{0}': 'IR 卷积：{0}',
      '增益 {0}': '增益 {0}',
      '還沒選擇 IR 檔。': '还没选择 IR 文件。',
      'De-Asspy 的處理讓聲音變大時，自動壓低以免削波。': 'De-Asspy 的处理让声音变大时，自动压低以免削波。',
      '戴耳機時，讓聲音像從你面前的兩支喇叭傳來：空間變大，人聲仍在正中央、音色不變。': '戴耳机时，让声音像从你面前的两只音箱传来：空间变大，人声仍在正中央、音色不变。',
      '頭型': '头型',
      '幫我挑': '帮我挑',
      '匯入 SOFA': '导入 SOFA',
      '喇叭角度': '音箱角度',
      '房間大小': '房间大小',
      '空間感': '空间感',
      '頭圍': '头围',
      '音色': '音色',
      '保留原音色': '保留原音色',
      '真實喇叭': '真实音箱',
      '小': '小',
      '中': '中',
      '大': '大',
      '只有喇叭': '只有音箱',
      '情境': '情境', '自然': '自然', '近場': '近场', '客廳': '客厅', '寬闊': '宽阔', '自訂': '自定', '細調': '细调',
      '先選一個情境，再用「空間感」調多少；其他的在「細調」裡。': '先选一个情境，再用「空间感」调多少；其他的在「细调」里。',
      '用 iPhone 掃描自己的頭型？': '用 iPhone 扫描自己的头型？',
      '刪除這個頭型': '删除这个头型',
      '已匯入 {0}（{1} 個方向）': '已导入 {0}（{1} 个方向）',
      '匯入失敗：{0}': '导入失败：{0}',
      '虛擬喇叭 · {0}': '虚拟音箱 · {0}',
      '挑一個最像在你面前的頭型': '挑一个最像在你面前的头型',
      '播放一首熟悉、人聲清楚的歌，戴上耳機。每一回合切換 A 和 B 聽聽看，選人聲比較像在你面前、在頭外面、聽起來自然的那個。': '播放一首熟悉、人声清楚的歌，戴上耳机。每一回合切换 A 和 B 听听看，选人声比较像在你面前、在头外面、听起来自然的那个。',
      '第 {0} / {1} 回合': '第 {0} / {1} 回合',
      '聽 A': '听 A',
      '聽 B': '听 B',
      'A 比較好': 'A 比较好',
      'B 比較好': 'B 比较好',
      '差不多': '差不多',
      '最適合你的是：{0}': '最适合你的是：{0}',
      '套用': '应用',
      '還原': '还原',
      '換歌或換輸出了，已還原原本的設定': '换歌或换输出了，已还原原本的设置',
      '取消': '取消',
      'iPhone 掃描頭型（進階）': 'iPhone 扫描头型（进阶）',
      '1. 用有 Face ID 的 iPhone 和 3D 掃描 App 掃你的頭和兩邊耳朵，匯出 3D 網格（OBJ 或 STL）。耳朵的細節要清楚。': '1. 用有 Face ID 的 iPhone 和 3D 扫描 App 扫你的头和两边耳朵，导出 3D 网格（OBJ 或 STL）。耳朵的细节要清楚。',
      '2. 在電腦上用開源的 Mesh2HRTF 做聲學模擬，算出 SOFA 檔（要跑好幾個小時）。': '2. 在电脑上用开源的 Mesh2HRTF 做声学模拟，算出 SOFA 文件（要跑好几个小时）。',
      '3. 回到這裡按「匯入 SOFA」。': '3. 回到这里按「导入 SOFA」。',
      '提醒：手機掃描的耳廓細節常常不夠，前後方向反而可能更容易混淆。多數人用內建頭型配合「幫我挑」就很準。': '提醒：手机扫描的耳廓细节常常不够，前后方向反而可能更容易混淆。多数人用内置头型配合「帮我挑」就很准。',
      '知道了': '知道了',
    },
    ja: {
      '線性相位 EQ': 'リニアフェーズ EQ', '分聲道 EQ': 'チャンネル別 EQ', 'IR 摺積': 'IR 畳み込み', '多頻段壓縮': 'マルチバンドコンプ',
      '線性相位': 'リニアフェーズ', 'M / S 聲道的 {0} 段': 'M / S チャンネルのバンド {0} 個', '傾斜 {0} 段': 'チルト {0} 個', '不是 12 dB/oct 的高低通 {0} 段': '12 dB/oct 以外のハイ／ローパス {0} 個', '不改變相位，但聲音會晚約 {0} ms 出來。分聲道、陷波這些頻段仍是一般的（最小相位）。': '位相は変わりませんが、音が約 {0} ms 遅れます。チャンネル別やノッチなどのバンドは通常（最小位相）のままです。',
      '把上面參數等化器的曲線改用線性相位 FIR 執行：不改變相位，但聲音會晚一點出來（約 {0} ms）。': '上のパラメトリック EQ をリニアフェーズ FIR で処理します。位相は変わりませんが、音が少し遅れます（約 {0} ms）。',
      '每一段只作用在一個聲道：左、右、中央（M）或兩側（S）。': '各バンドは 1 つのチャンネルだけに効きます：左、右、ミッド（M）、サイド（S）。',
      '新增頻段': 'バンドを追加', '匯入 REW / Equalizer APO': 'REW / Equalizer APO から読み込む', '刪除': '削除',
      '用脈衝響應（.wav）模擬房間、喇叭或耳機的聲音，或做校正。': 'インパルス応答（.wav）で部屋・スピーカー・ヘッドホンの音を再現、または補正します。',
      '選擇檔案': 'ファイルを選択', '未選擇': '未選択', '增益': 'ゲイン', '低 / 中分頻': '低 / 中クロスオーバー', '中 / 高分頻': '中 / 高クロスオーバー',
      '起始': 'アタック', '釋放': 'リリース', '低頻': '低域', '中頻': '中域', '高頻': '高域', '門檻': 'スレッショルド', '比例': 'レシオ', '補償': 'メイクアップ',
      '低、中、高三段各自壓縮，控制動態而不讓整體一起忽大忽小。': '低・中・高域を別々に圧縮し、全体が揺れずにダイナミクスを整えます。',
      '自動防削波': '自動クリップ防止', '延遲 {0} ms': '遅延 {0} ms', '頻率': '周波数', '類型': 'タイプ', '聲道': 'チャンネル',
      '分聲道 EQ · {0} 段': 'チャンネル別 EQ · {0} バンド', '沒有找到濾波器': 'フィルターが見つかりません', '已匯入 {0} 段': '{0} バンドを読み込みました',
      '虛擬喇叭': 'バーチャルスピーカー',
      'EQ · {0} 段': 'EQ · {0} バンド',
      '進階 {0} 段': '詳細 {0} バンド',
      '每一段可以作用在兩聲道、單一聲道、中央（M）或兩側（S），各有自己的顏色和曲線。': '各バンドは両チャンネル、片チャンネル、中央（M）、サイド（S）のどれかに効き、それぞれ色と曲線を持ちます。',
      '兩組設定，一鍵切換比較': '2 つの設定を切り替えて比較',
      '把目前這組複製到另一組': 'この設定をもう一方にコピー',
      '複製到 B': 'B にコピー',
      '複製到 A': 'A にコピー',
      '拖曳圓點調整頻率和增益，滾輪調 Q（高低通調斜率），空白處點兩下新增頻段。': '点をドラッグで周波数とゲイン、ホイールで Q（ハイ／ローパスはスロープ）、空いた所をダブルクリックでバンド追加。',
      '陷波': 'ノッチ',
      '帶通': 'バンドパス',
      '傾斜': 'チルト',
      '還沒有頻段。按「+」或在圖上點兩下新增。': 'バンドがまだありません。＋ を押すかグラフをダブルクリック。',
      '按住只聽這一段影響的頻率範圍，放開就回來': '押している間だけ、このバンドが効く帯域だけを聴きます',
      '按住單獨聽': '押してソロ',
      '頻段 {0}': 'バンド {0}',
      'L+R：兩聲道；M：中央（人聲、低音）；S：兩側（空間感）': 'L+R：両チャンネル、M：中央（ボーカル・低音）、S：サイド（空間）',
      '斜率': 'スロープ',
      '數值越大，影響的頻率範圍越窄': '大きいほど狭い範囲に効きます',
      '峰值': 'ピーク',
      '低架': 'ローシェルフ',
      '高架': 'ハイシェルフ',
      '低通': 'ローパス',
      '高通': 'ハイパス',
      '延遲 {0} ms（播放時間和歌詞已扣除）': '遅延 {0} ms（再生時間と歌詞は補正済み）',
      'De-Asspy 核心沒有載入。': 'De-Asspy のコアが読み込まれていません。', '目前的輸出方式（Web Audio）沒有 De-Asspy 的 WebAssembly 版本，它不會作用。': '現在の出力方式（Web Audio）には De-Asspy の WebAssembly 版がないため、効きません。',
      'De-Asspy 總開關關著。': 'De-Asspy がオフです。',
      '延遲約 {0} ms': '遅延 約 {0} ms',
      '上面的參數等化器關著或沒有頻段，線性相位沒有東西可做。': '上のパラメトリック EQ がオフかバンドがないため、リニアフェーズで処理するものがありません。',
      '{0} 段': '{0} バンド',
      '還沒有作用中的頻段。': '有効なバンドがまだありません。',
      'IR 摺積：{0}': 'IR 畳み込み：{0}',
      '增益 {0}': 'ゲイン {0}',
      '還沒選擇 IR 檔。': 'IR ファイルがまだ選ばれていません。',
      'De-Asspy 的處理讓聲音變大時，自動壓低以免削波。': 'De-Asspy の処理で音が大きくなったとき、クリップしないよう自動で下げます。',
      '戴耳機時，讓聲音像從你面前的兩支喇叭傳來：空間變大，人聲仍在正中央、音色不變。': 'ヘッドホンでも、目の前の 2 本のスピーカーから鳴っているように聞こえます。空間は広がり、ボーカルは中央のまま、音色も変わりません。',
      '頭型': '頭部',
      '幫我挑': '選んでもらう',
      '匯入 SOFA': 'SOFA を読み込む',
      '喇叭角度': 'スピーカー角度',
      '房間大小': '部屋の広さ',
      '空間感': '空間の量',
      '頭圍': '頭の大きさ',
      '音色': '音色',
      '保留原音色': '元の音色のまま',
      '真實喇叭': '実際のスピーカー',
      '小': '小',
      '中': '中',
      '大': '大',
      '只有喇叭': 'スピーカーのみ',
      '情境': 'シーン', '自然': 'ナチュラル', '近場': 'ニアフィールド', '客廳': 'リビング', '寬闊': '広め', '自訂': 'カスタム', '細調': '微調整',
      '先選一個情境，再用「空間感」調多少；其他的在「細調」裡。': 'シーンを選び、「空間の量」で量を調整。そのほかは「微調整」に。',
      '用 iPhone 掃描自己的頭型？': 'iPhone で自分の頭をスキャンするには？',
      '刪除這個頭型': 'この頭部を削除',
      '已匯入 {0}（{1} 個方向）': '{0} を読み込みました（{1} 方向）',
      '匯入失敗：{0}': '読み込めませんでした：{0}',
      '虛擬喇叭 · {0}': 'バーチャルスピーカー · {0}',
      '挑一個最像在你面前的頭型': 'いちばん目の前で鳴っているように聞こえる頭部を探す',
      '播放一首熟悉、人聲清楚的歌，戴上耳機。每一回合切換 A 和 B 聽聽看，選人聲比較像在你面前、在頭外面、聽起來自然的那個。': 'よく知っていてボーカルがはっきりした曲を、ヘッドホンで再生してください。各ラウンドで A と B を切り替えて聴き、ボーカルがより目の前・頭の外で自然に聞こえる方を選んでください。',
      '第 {0} / {1} 回合': 'ラウンド {0} / {1}',
      '聽 A': 'A を聴く',
      '聽 B': 'B を聴く',
      'A 比較好': 'A がいい',
      'B 比較好': 'B がいい',
      '差不多': '同じくらい',
      '最適合你的是：{0}': 'あなたに合うのは：{0}',
      '套用': '適用',
      '還原': '元に戻す',
      '換歌或換輸出了，已還原原本的設定': '曲か出力が変わったので、元の設定に戻しました',
      '取消': 'キャンセル',
      'iPhone 掃描頭型（進階）': 'iPhone で頭部をスキャン（上級）',
      '1. 用有 Face ID 的 iPhone 和 3D 掃描 App 掃你的頭和兩邊耳朵，匯出 3D 網格（OBJ 或 STL）。耳朵的細節要清楚。': '1. Face ID 搭載の iPhone と 3D スキャンアプリで頭と両耳をスキャンし、3D メッシュ（OBJ か STL）を書き出します。耳の細部がはっきり写るように。',
      '2. 在電腦上用開源的 Mesh2HRTF 做聲學模擬，算出 SOFA 檔（要跑好幾個小時）。': '2. パソコンでオープンソースの Mesh2HRTF による音響シミュレーションを行い、SOFA ファイルを作ります（数時間かかります）。',
      '3. 回到這裡按「匯入 SOFA」。': '3. ここに戻って「SOFA を読み込む」を押します。',
      '提醒：手機掃描的耳廓細節常常不夠，前後方向反而可能更容易混淆。多數人用內建頭型配合「幫我挑」就很準。': '注意：スマホのスキャンでは耳の細部が足りないことが多く、前後の区別がかえって難しくなる場合があります。多くの人は内蔵の頭部と「選んでもらう」で十分です。',
      '知道了': 'わかりました',
    },
  };
  // the stage's lines in the signal path (made by the module on the host side)
  const PATH = {
    en: { '線性相位 EQ': 'Linear-phase EQ', '多頻段壓縮': 'Multiband compressor', '延遲 {0} ms（播放時間與歌詞已扣除）': 'Delay {0} ms (taken off the play time and lyrics)' },
    'zh-Hans': { '線性相位 EQ': '线性相位 EQ', '多頻段壓縮': '多频段压缩', '延遲 {0} ms（播放時間與歌詞已扣除）': '延迟 {0} ms（播放时间与歌词已扣除）' },
    ja: { '線性相位 EQ': 'リニアフェーズ EQ', '多頻段壓縮': 'マルチバンドコンプ', '延遲 {0} ms（播放時間與歌詞已扣除）': '遅延 {0} ms（再生時間と歌詞から差し引き済み）' },
  };
  if (typeof I18N_DICT !== 'undefined') for (const k of Object.keys(TR)) if (I18N_DICT[k]) Object.assign(I18N_DICT[k], TR[k], PATH[k]);

  const TYPES = [['PK', T('峰值')], ['LSC', T('低架')], ['HSC', T('高架')], ['LP', T('低通')], ['HP', T('高通')]];
  const CHS = [['L', 'L'], ['R', 'R'], ['M', 'M'], ['S', 'S']];
  const hz = f => f >= 1000 ? (f / 1000).toFixed(f >= 10000 ? 1 : 2).replace(/\.?0+$/, '') + ' kHz' : Math.round(f) + ' Hz';
  const db = v => `${v > 0 ? '+' : ''}${(+v).toFixed(1)} dB`;
  const fToPos = f => Math.round(Math.log(Math.min(22000, Math.max(10, f)) / 10) / Math.log(2200) * 1000), posToF = p => Math.round(10 * Math.pow(2200, p / 1000));

  // REW / Equalizer APO filter text → bands on one channel ("Channel: L"; all channels: on L and on R)
  function parseFilters(text) {
    const out = []; let chans = ['LR'];
    for (const line of String(text).split(/\r?\n/)) {
      const ch = line.match(/^\s*Channel\s*:\s*(.+)$/i);
      if (ch) { const c = ch[1].toUpperCase().split(/\s+/).filter(x => ['L', 'R'].includes(x)); chans = c.length === 1 ? c : ['LR']; continue; }
      const m = line.match(/Filter\s*\d*\s*:\s*(ON|OFF)\s+(PK|PEQ|LSC?|HSC?|LPQ?|HPQ?|NO|BP)\b(.*)$/i);
      if (!m) continue;
      const t = m[2].toUpperCase(), rest = m[3];
      const fc = +(rest.match(/Fc\s+([\d.]+)\s*Hz/i) || [])[1], gain = +(rest.match(/Gain\s+(-?[\d.]+)\s*dB/i) || [])[1] || 0;
      const q = +(rest.match(/\bQ\s+([\d.]+)/i) || [])[1] || (t === 'NO' ? 30 : 0.707);
      if (!(fc > 0)) continue;
      const type = t === 'PEQ' ? 'PK' : t.startsWith('LS') ? 'LSC' : t.startsWith('HS') ? 'HSC' : t.startsWith('LP') ? 'LP' : t.startsWith('HP') ? 'HP' : t === 'NO' ? 'NOTCH' : t;
      for (const c of chans) out.push({ on: m[1].toUpperCase() === 'ON', type, ch: c, fc, gain, q, slope: 12 });
    }
    return out.slice(0, 32);
  }

  /* This stage's bands as Equalizer APO text (after MIKU's own lines, which are on every channel), and what that format
   * cannot say: M / S, tilt, pass filters steeper or gentler than 12 dB/oct, linear phase. */
  function filtersText(bands, linearPhase) {
    const APO = { PK: 'PK', LSC: 'LSC', HSC: 'HSC', LP: 'LP', HP: 'HP', NOTCH: 'NO', BP: 'BP' };
    const fits = b => ['LR', 'L', 'R'].includes(b.ch || 'LR') && APO[b.type] && !((b.type === 'LP' || b.type === 'HP') && (b.slope || 12) !== 12);
    const lines = []; let cur = 'all', n = 0;
    for (const b of bands.filter(fits)) {
      const ch = (b.ch || 'LR') === 'LR' ? 'all' : b.ch;
      if (ch !== cur) { lines.push('Channel: ' + ch); cur = ch; }
      const g = ['PK', 'LSC', 'HSC'].includes(b.type) ? ` Gain ${(+b.gain || 0).toFixed(1)} dB` : '';
      lines.push(`Filter ${++n}: ${b.on !== false ? 'ON' : 'OFF'} ${APO[b.type]} Fc ${Math.round(b.fc)} Hz${g} Q ${(+b.q || 0.707).toFixed(2)}`);
    }
    if (cur !== 'all') lines.push('Channel: all');
    const left = [], ms = bands.filter(b => b.ch === 'M' || b.ch === 'S').length, tilt = bands.filter(b => b.type === 'TILT' && b.ch !== 'M' && b.ch !== 'S').length;
    const slope = bands.filter(b => (b.type === 'LP' || b.type === 'HP') && (b.slope || 12) !== 12 && b.ch !== 'M' && b.ch !== 'S').length;
    if (ms) left.push(T`M / S 聲道的 ${ms} 段`);
    if (tilt) left.push(T`傾斜 ${tilt} 段`);
    if (slope) left.push(T`不是 12 dB/oct 的高低通 ${slope} 段`);
    if (linearPhase) left.push(T('線性相位'));
    return { text: lines.length ? '# De-Asspy\n' + lines.join('\n') : '', left };
  }

  MikuExt.register({
    id: 'prodsp',
    async init(api) {
      let s = null, status = [], ready = false, blocked = null;
      const load = async () => { const r = await api.rpc('get'); s = r.settings; ready = r.ready !== false; blocked = r.blocked || null; status = r.status || []; };
      try { await load(); } catch (e) { console.error('[prodsp]', e); return; }
      let heads = [];
      const loadHeads = async () => { try { const r = await api.rpc('heads'); heads = (r && r.heads) || []; } catch (e) { console.error('[prodsp]', e); } };
      loadHeads();
      let timer = 0;
      /* MIKU's merged order (Dsp.v 4): this module has no card and no master switch of its own there; its tools sit on
       * MIKU's small cards (EQ, 空間, 輸出), each with its switch, and the stage is on while any of them is. Settings
       * left with the master off and tools on (an older panel) keep sounding as they did: those tools are switched off. */
      const merged = () => typeof Dsp !== 'undefined' && Dsp.v >= 4;
      const anyTool = () => !!(s.ir.on || (s.space && s.space.on) || s.comp.on || s.linearPhase || s.bands.some(b => b.on !== false));
      const norm = () => {
        if (!s || !merged() || s.on || !anyTool()) return false;
        s.ir.on = false; if (s.space) s.space.on = false; s.comp.on = false; s.linearPhase = false; s.bands.forEach(b => { b.on = false; });
        return true;
      };
      const send = () => { if (s && merged()) s.on = anyTool(); clearTimeout(timer); timer = setTimeout(async () => { try { const r = await api.rpc('set', { settings: s }); if (r && r.status) status = r.status; } catch (e) { console.error('[prodsp]', e); } }, 60); };
      // 單獨聽: a preview session (played, never saved). Letting go or leaving the window ends it and sends the confirmed
      // settings again; a redraw keeps it only while the button is still held (prodsp-eq.js), so it can never be left on.
      let pv = false;
      const pvBegin = settings => { pv = true; clearTimeout(timer); return api.rpc('preview', { settings }).catch(e => console.error('[prodsp]', e)); };
      const pvEnd = () => { if (!pv) return; pv = false; return api.rpc('set', { settings: s }).catch(e => console.error('[prodsp]', e)); };
      const rate = () => (App.state.signal && App.state.signal.outputRate) || 48000;
      // a band only this stage can play (MIKU's own EQ: both channels; peak, shelves, 12 dB/oct pass filters)
      const stageOnly = b => (b.ch && b.ch !== 'LR') || !['PK', 'LSC', 'HSC', 'LP', 'HP'].includes(b.type) || ((b.type === 'LP' || b.type === 'HP') && (b.slope || 12) !== 12);
      let union = null;   // MIKU's EQ card's list (eq())
      // the linear-phase FIR's delay (native/prodsp_math.h linearPhaseTaps: a power of two, at least a third of a second)
      const activeBands = () => s.bandsOn === false ? 0 : s.bands.filter(b => b.on && (b.gain || ['LP', 'HP', 'NOTCH', 'BP'].includes(b.type))).length;
      // MIKU's EQ has something for the linear-phase FIR to run
      const hostEqLive = () => { const d = App.settings.dsp; return !!(d && d.eqOn && (d.bands || []).some(b => b.on && (['LP', 'HP'].includes(String(b.type).toUpperCase()) || Math.abs(b.gain) > 1e-6))); };
      const lpMs = () => { let n = 4096; while (n < rate() / 3) n *= 2; return Math.round(1000 * (Math.min(n, 131072) / 2 + 512) / rate()); };

      const ownBand = b => ({ on: b.on !== false, type: b.type, ch: b.ch || 'LR', fc: +b.fc, gain: +b.gain || 0, q: +b.q || 0.707, slope: b.slope || 12 });
      api.dspPanel({
        /* the same EQ as MIKU's (Dsp.v 3): its presets, 全部歸零 and text carry this stage's bands and linear phase */
        eqState() { return s ? { bands: s.bands.map(ownBand), linearPhase: !!s.linearPhase } : null; },
        eqApply(st, cfg) {
          if (!s) return;
          s.bands = (st && Array.isArray(st.bands) ? st.bands : []).map(ownBand).slice(0, 32);
          if (st && typeof st.linearPhase === 'boolean') s.linearPhase = st.linearPhase;
          if (s.bands.length || s.linearPhase) s.on = true;
          s.bandsOn = !!(cfg && cfg.eqOn);
          union = null; send();
        },
        eqText() { return s ? filtersText(s.bands, !!s.linearPhase) : null; },
        /* 整組存檔 (MIKU's whole-chain saves): all of this stage's settings */
        saveState() { return s ? JSON.parse(JSON.stringify(s)) : null; },
        loadState(st) { if (!s || !st || typeof st !== 'object') return; s = { ...s, ...st }; norm(); union = null; send(); },
        eqImport(text, cfg) {
          if (!s) return 0;
          const bands = parseFilters(text);
          if (!bands.length) return 0;
          cfg.bands = bands.filter(b => !stageOnly(b)).map(b => ({ on: b.on, type: b.type, fc: b.fc, gain: b.gain, q: b.q }));
          s.bands = bands.filter(stageOnly).map(ownBand);
          if (s.bands.length) s.on = true;
          s.bandsOn = true; union = null; send();
          return bands.length;
        },
        active() {
          if (!s || !s.on || !ready) return [];   // (not shown as working where the playback cannot run it)
          const r = [], n = activeBands();
          // a v2 panel: each step opens its card
          const v2 = typeof Dsp !== 'undefined' && Dsp.v >= 2, v3 = v2 && Dsp.v >= 3;
          // (v3: the EQ tools live in MIKU's EQ card, so their steps open that)
          // (v4: the small card each step is on, and no module name in front: MIKU's order has no card called De-Asspy)
          const v4 = v2 && Dsp.v >= 4, AT = { lp: 'eq', bands: 'eq', ir: 'space', space: 'space', comp: 'out' };
          const step = (key, text) => r.push(v2 ? { key: v3 && (key === 'lp' || key === 'bands') ? 'eq' : 'prodsp.' + key, text: v4 ? text : 'De-Asspy：' + text, ...(v4 ? { at: AT[key] } : {}) } : text);
          if (s.linearPhase && hostEqLive()) step('lp', T('線性相位 EQ'));
          if (n) step('bands', v4 ? T`進階 ${n} 段` : T`EQ · ${n} 段`);
          if (s.ir.on && s.ir.path) step('ir', T('IR 摺積'));
          if (s.space && s.space.on) step('space', T('虛擬喇叭'));
          if (s.comp.on) step('comp', T('多頻段壓縮'));
          return r;
        },
        /* MIKU's EQ card, 進階 (Dsp.v 3): MIKU's bands and this module's per-channel bands as one list. A band MIKU's own
         * EQ can play (both channels; peak, shelves, 12 dB/oct pass filters) stays in MIKU's bands, so every playback
         * core runs it as before; the rest (one channel, M / S, notch, band-pass, tilt, steeper slopes) runs in this
         * stage. The card's switch is the switch of both. Linear phase is a choice in the card. */
        eq(ui) {
          if (!s || !window.DeAsspyEq) return null;
          const cfg = ui.cfg;
          const plain = b => ({ on: b.on !== false, type: b.type, fc: +b.fc, gain: +b.gain || 0, q: +b.q || 0.707 });
          const own = b => ({ on: b.on !== false, type: b.type, ch: b.ch || 'LR', fc: +b.fc, gain: +b.gain || 0, q: +b.q || 0.707, slope: b.slope || 12 });
          const key = () => JSON.stringify([cfg.bands.map(plain), s.bands.map(own)]);
          // the list keeps its order (and the chosen band) while bands move between the two
          if (!union || union.key !== key()) union = { bands: [...cfg.bands.map(b => ({ ...plain(b), type: String(b.type || 'PK').toUpperCase().replace(/^LS$/, 'LSC').replace(/^HS$/, 'HSC'), ch: 'LR', slope: 12 })), ...s.bands.map(own)] };
          const u = union;
          u.bandsB = s.bandsB || []; u.abSlot = s.abSlot === 'B' ? 'B' : 'A';
          const write = () => {
            const st = u.bands.filter(stageOnly).map(own);
            if (st.length && !s.bands.length) s.on = true;
            cfg.bands = u.bands.filter(b => !stageOnly(b)).map(plain);
            s.bands = st; s.bandsB = u.bandsB; s.abSlot = u.abSlot; s.bandsOn = !!cfg.eqOn;
            cfg.presetName = '';
            union.key = key();
          };
          const on = () => { if (!cfg.eqOn) { cfg.eqOn = true; cfg.enabled = true; s.bandsOn = true; } };
          const importUnion = async () => {
            try {
              const r = await api.rpc('pickText'); if (!r || !r.text) return;
              const bands = parseFilters(r.text);
              if (!bands.length) return toast(T('沒有找到濾波器'));
              u.bands = bands; write(); on(); ui.push(); send(); ui.render();
              toast(T`已匯入 ${bands.length} 段`);
            } catch (e) { console.error('[prodsp]', e); }
          };
          const node = DeAsspyEq.editor({
            s: u, T, slide: ui.slide, sw: ui.sw, rate, importText: importUnion, noImport: true,   // (MIKU's card has 匯入 / 匯出)
            set: (fn, redraw) => { fn(u); write(); on(); ui.push(); send(); if (redraw) ui.render(); },
            live: () => { write(); ui.edited(); send(); },
            // 單獨聽: MIKU's own EQ steps aside too, so only the one band's range is heard
            preview: settings => { Host.call('dsp', { ...cfg, eqOn: false, preview: true }); return pvBegin({ ...s, ...settings, ir: s.ir, space: s.space, comp: s.comp }); },
            restore: () => { const r = pvEnd(); Host.call('dsp', cfg); return r; },
          });
          const lpSw = v => { s.linearPhase = v; if (v) s.on = true; send(); ui.render(); };
          const lp = h('div', { class: 'dsp-row dsp-opt' }, h('div', { class: 'dsp-opt-t' }, h('span', { class: 'dsp-opt-n' }, T('線性相位')),
            h('small', { class: 'muted' }, T`不改變相位，但聲音會晚約 ${lpMs()} ms 出來。分聲道、陷波這些頻段仍是一般的（最小相位）。`)), ui.sw(!!s.linearPhase, lpSw));
          // where the playback cannot run the stage, its bands (one channel, notch…) and linear phase do nothing: say so
          const off = ready ? null : h('div', { class: 'dsp-why' }, blocked === 'web' ? T('目前的輸出方式（Web Audio）沒有 De-Asspy 的 WebAssembly 版本，它不會作用。') : T('De-Asspy 核心沒有載入。'));
          return h('div', { class: 'prodsp-eq' }, off, node, lp);
        },
        draw(box, ui) {
          if (!(window.DeAsspyEq && DeAsspyEq.holding())) pvEnd();
          if (!s) return;
          if (norm()) send();
          const set = (fn, redraw) => { fn(s); send(); if (redraw) ui.redraw(); };
          const v4 = ui.v >= 4;
          const on = ui.live && (v4 || s.on) && ready;
          const st = status.find(x => x && (x.error || x.latency)) || {};
          const kids = [];
          if (st.error) kids.push(h('div', { class: 'dsp-hint', style: { color: 'var(--danger, #e66)', marginTop: 0 } }, st.error));
          const opt = (name, desc, val, toggle) => h('div', { class: 'dsp-row dsp-opt' }, h('div', { class: 'dsp-opt-t' }, h('span', { class: 'dsp-opt-n' }, name), h('small', { class: 'muted' }, desc)), ui.sw(val, toggle));

          /* linear-phase EQ */
          const lpText = T`把上面參數等化器的曲線改用線性相位 FIR 執行：不改變相位，但聲音會晚一點出來（約 ${lpMs()} ms）。`;

          /* the EQ (the per-channel bands): prodsp-eq.js */
          const importText = async () => {
            try {
              const r = await api.rpc('pickText'); if (!r || !r.text) return;
              const bands = parseFilters(r.text);
              if (!bands.length) return toast(T('沒有找到濾波器'));
              set(x => { x.bands = bands; x.bandsOn = true; x.on = true; }, true);
              toast(T`已匯入 ${bands.length} 段`);
            } catch (e) { console.error('[prodsp]', e); }
          };
          const bandKids = ui.v >= 3 ? [] : [window.DeAsspyEq ? DeAsspyEq.editor({
            s, T, slide: ui.slide, sw: ui.sw, set, live: send, rate, importText,
            preview: pvBegin, restore: pvEnd,
          }) : h('div', { class: 'dsp-hint' }, 'prodsp-eq.js')];

          /* impulse response */
          const irKids = [h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, T('用脈衝響應（.wav）模擬房間、喇叭或耳機的聲音，或做校正。')),
            h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl grow' }, s.ir.path ? s.ir.path.split(/[\\/]/).pop() : T('未選擇')),
              h('button', { class: 'btn small', onclick: async () => { try { const r = await api.rpc('pickIr'); if (r && r.path) set(x => { x.ir.path = r.path; x.ir.on = true; x.on = true; }, true); } catch (e) { console.error('[prodsp]', e); } } }, T('選擇檔案')))];
          if (s.ir.on) irKids.push(ui.slide(T('增益'), -24, 12, 0.5, s.ir.gain, db, v => { s.ir.gain = v; send(); }, undefined, { def: 0 }));

          /* compressor */
          const c = s.comp, compKids = [h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, T('低、中、高三段各自壓縮，控制動態而不讓整體一起忽大忽小。'))];
          if (c.on) {
            compKids.push(ui.slide(T('低 / 中分頻'), 40, 2000, 10, c.lo, hz, v => { c.lo = v; send(); }, undefined, { def: 200, snaps: [100, 150, 250, 300, 500] }), ui.slide(T('中 / 高分頻'), 500, 16000, 50, c.hi, hz, v => { c.hi = v; send(); }, undefined, { def: 3000, snaps: [2000, 4000, 5000, 8000] }),
              ui.slide(T('起始'), 0.1, 200, 0.1, c.attack, v => `${(+v).toFixed(1)} ms`, v => { c.attack = v; send(); }, undefined, { def: 10, snaps: [1, 5, 20, 50] }),
              ui.slide(T('釋放'), 5, 2000, 5, c.release, v => `${Math.round(v)} ms`, v => { c.release = v; send(); }, undefined, { def: 150, snaps: [50, 100, 250, 500, 1000] }));
            [T('低頻'), T('中頻'), T('高頻')].forEach((n, i) => {
              const b = c.bands[i];
              compKids.push(h('div', { class: 'dsp-sub' }, n),
                ui.slide(T('門檻'), -60, 0, 0.5, b.threshold, v => `${(+v).toFixed(1)} dB`, v => { b.threshold = v; send(); }, undefined, { def: -24, snaps: [-12, -18, -30, -36] }),
                ui.slide(T('比例'), 1, 20, 0.1, b.ratio, v => `${(+v).toFixed(1)}:1`, v => { b.ratio = v; send(); }, undefined, { def: 2, snaps: [1.5, 3, 4, 6, 10] }),
                ui.slide(T('補償'), -12, 12, 0.5, b.makeup, db, v => { b.makeup = v; send(); }, undefined, { def: 0 }));
            });
          }

          /* virtual speakers */
          const sp = s.space, spKids = [h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, T('戴耳機時，讓聲音像從你面前的兩支喇叭傳來：空間變大，人聲仍在正中央、音色不變。'))];
          if (sp.on) {
            // the settings first (one tap), how much with one slider; the head, the angle, the room and the tone under 細調
            const pct = v => `${Math.round(v)}%`, preset = SPACE_PRESETS.find(x => x.angle === Math.round(sp.angle) && Math.abs(x.room - sp.room) < 0.005);
            spKids.push(h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl' }, T('情境')),
              h('div', { class: 'chips' }, ...SPACE_PRESETS.map(x => h('button', { class: 'chip' + (preset === x ? ' on' : ''),
                onclick: () => set(y => { Object.assign(y.space, { angle: x.angle, room: x.room, amount: x.amount }); }, true) }, T(x.name))),
                preset ? null : h('span', { class: 'chip on', style: { cursor: 'default' } }, T('自訂')))));
            spKids.push(ui.slide(T('空間感'), 0, 100, 1, Math.round(sp.amount * 100), v => +v === 0 ? T('只有喇叭') : pct(v), v => { sp.amount = v / 100; send(); }, undefined, { def: Math.round((preset || SPACE_PRESETS[0]).amount * 100), snaps: [10, 20, 30, 45] }));
            spKids.push(h('div', { class: 'dsp-hint' }, T('先選一個情境，再用「空間感」調多少；其他的在「細調」裡。')));
            const more = h('details', { class: 'prodsp-more' }, h('summary', null, T('細調')));
            try { more.open = localStorage.getItem('prodsp.space.more') === '1'; } catch { }
            more.ontoggle = () => { try { localStorage.setItem('prodsp.space.more', more.open ? '1' : '0'); } catch { } };
            spKids.push(more);
            const fine = [];
            const sel = h('select', { class: 'sel grow', onchange: () => set(x => { x.space.head = sel.value; }, true) });
            const list = heads.length ? heads : [{ id: sp.head, name: sp.head }];
            for (const hd of list) sel.append(h('option', { value: hd.id, selected: hd.id === sp.head }, hd.name));
            const cur = list.find(x => x.id === sp.head);
            fine.push(h('div', { class: 'dsp-row prodsp-head' }, h('span', { class: 'dsp-lbl' }, T('頭型')), sel,
              h('button', { class: 'btn small', onclick: () => pickHead() }, T('幫我挑')),
              h('button', { class: 'btn small ghost', onclick: () => importSofa() }, T('匯入 SOFA')),
              cur && cur.builtIn === false ? h('button', { class: 'btn small ghost', title: T('刪除這個頭型'), onclick: async () => {
                try { const r = await api.rpc('deleteHead', { id: sp.head }); heads = r.heads || heads; if (r.settings) s = r.settings; ui.redraw(); } catch (e) { console.error('[prodsp]', e); }
              } }, T('刪除')) : null));
            fine.push(ui.slide(T('喇叭角度'), 10, 60, 1, sp.angle, v => `±${Math.round(v)}°`, v => { sp.angle = v; send(); }, undefined, { def: 30, snaps: [20, 40, 45] }),
              ui.slide(T('房間大小'), 0, 100, 1, Math.round(sp.room * 100), v => v < 34 ? T('小') : v < 67 ? T('中') : T('大'), v => { sp.room = v / 100; send(); }, undefined, { def: 20, snaps: [50, 80] }),
              ui.slide(T('頭圍'), 80, 120, 1, Math.round(sp.size * 100), pct, v => { sp.size = v / 100; send(); }, undefined, { def: 100 }));
            fine.push(h('div', { class: 'dsp-row' }, h('span', { class: 'dsp-lbl' }, T('音色')),
              h('div', { class: 'chips' }, ...[['original', T('保留原音色')], ['speakers', T('真實喇叭')]].map(([k, n]) =>
                h('button', { class: 'chip' + (sp.timbre === k ? ' on' : ''), onclick: () => set(x => { x.space.timbre = k; }, true) }, n)))));
            fine.push(h('div', { class: 'dsp-hint' }, h('a', { href: '#', onclick: e => { e.preventDefault(); scanHelp(); } }, T('用 iPhone 掃描自己的頭型？'))));
            more.append(...fine);
          }

          // each tool's own saves (MIKU's 存檔 row: a click sets that tool back to it)
          if (ui.slots) {
            const part = (k, kids) => kids.push(ui.slots(k, () => s[k], v => { s[k] = { ...s[k], ...v }; if (v.on) s.on = true; send(); }));
            part('ir', irKids); part('space', spKids); part('comp', compKids);
          }
          const lat = st.latency > 0 ? Math.round(1000 * st.latency / rate()) : 0;
          const masterSw = ui.sw(s.on, v => set(x => { x.on = v; if (v && !App.settings.dsp.enabled) { App.settings.dsp.enabled = true; Host.call('dsp', App.settings.dsp); } }));
          const lpSw = v => set(x => { x.linearPhase = v; if (v) x.on = true; });
          if (!(ui.v >= 2)) {
            // an older MIKU: one De-Asspy card with the EQ tools in it
            kids.push(opt(T('線性相位 EQ'), lpText, s.linearPhase, lpSw));
            kids.push(h('div', { class: 'dsp-sub' }, 'EQ', h('small', { class: 'muted' }, T('每一段可以作用在兩聲道、單一聲道、中央（M）或兩側（S），各有自己的顏色和曲線。'))), ...bandKids);
            kids.push(opt(T('自動防削波'), '', s.autoPreamp, v => set(x => { x.autoPreamp = v; })));
            box.append(ui.card(on, h('span', null, 'De-Asspy', ' ', lat ? h('small', { class: 'muted' }, T`延遲 ${lat} ms`) : ''), masterSw, ...kids));
            box.append(ui.card(on && s.ir.on, T('IR 摺積'), ui.sw(s.ir.on, v => set(x => { x.ir.on = v; if (v) x.on = true; })), ...irKids));
            box.append(ui.card(on && sp.on, T('虛擬喇叭'), ui.sw(sp.on, v => set(x => { x.space.on = v; if (v) x.on = true; }, true)), ...spKids));
            box.append(ui.card(on && c.on, T('多頻段壓縮'), ui.sw(c.on, v => set(x => { x.comp.on = v; if (v) x.on = true; })), ...compKids));
            return;
          }
          /* a group of its own: the module's switch on its head, a card per tool, each saying whether it changes the sound */
          // (v4: no group head: the name is the panel's own title, where the delay is its tip; no master switch)
          if (v4) { if (lat && ui.note) ui.note(T`延遲 ${lat} ms（播放時間和歌詞已扣除）`); }
          else box.append(ui.head('De-Asspy', lat ? T`延遲 ${lat} ms（播放時間和歌詞已扣除）` : '', masterSw));
          kids.forEach(k => { if (v4) k.dataset.at = 'space out'; box.append(k); });   // an error from the stage
          const why = x => !ready ? (blocked === 'web' ? T('目前的輸出方式（Web Audio）沒有 De-Asspy 的 WebAssembly 版本，它不會作用。') : T('De-Asspy 核心沒有載入。')) : !v4 && !s.on ? T('De-Asspy 總開關關著。') : x || '';
          const eqLive = hostEqLive(), n = activeBands(), irName = s.ir.path ? s.ir.path.split(/[\\/]/).pop() : '';
          const headName = ((heads.find(x => x.id === sp.head) || {}).name) || sp.head;
          if (ui.v >= 3) {
            // the EQ tools are in MIKU's EQ card (eq() above); its switch is the bands' switch too
            const eqOn = !!App.settings.dsp.eqOn;
            if ((s.bandsOn !== false) !== eqOn) { s.bandsOn = eqOn; send(); }
          } else {
            box.append(ui.card(on && s.linearPhase && eqLive, T('線性相位 EQ'), ui.sw(s.linearPhase, lpSw), h('div', { class: 'dsp-hint', style: { marginTop: 0 } }, lpText),
              { key: 'prodsp.lp', summary: T`延遲約 ${lpMs()} ms`, idle: why(eqLive ? '' : T('上面的參數等化器關著或沒有頻段，線性相位沒有東西可做。')) }));
            box.append(ui.card(on && s.bandsOn !== false && n > 0, 'EQ', ui.sw(s.bandsOn !== false, v => set(x => { x.bandsOn = v; if (v) x.on = true; }, true)),
              ...bandKids,
              { key: 'prodsp.bands', summary: n ? T`${n} 段` : '', idle: why(n ? '' : T('還沒有作用中的頻段。')) }));
          }
          box.append(ui.card(on && s.ir.on && !!irName, irName ? T`IR 摺積：${irName}` : T('IR 摺積'), ui.sw(s.ir.on, v => set(x => { x.ir.on = v; if (v) x.on = true; })), ...irKids,
            { key: 'prodsp.ir', at: 'space', name: T('IR 摺積'), summary: T`增益 ${db(s.ir.gain)}`, idle: why(irName ? '' : T('還沒選擇 IR 檔。')) }));
          box.append(ui.card(on && sp.on, T('虛擬喇叭'), ui.sw(sp.on, v => set(x => { x.space.on = v; if (v) x.on = true; }, true)), ...spKids,
            { key: 'prodsp.space', at: 'space', summary: `${T((SPACE_PRESETS.find(x => x.angle === Math.round(sp.angle) && Math.abs(x.room - sp.room) < 0.005) || { name: '自訂' }).name)} · ${T('空間感')} ${Math.round(sp.amount * 100)}% · ${headName}`, idle: why('') }));
          box.append(ui.card(on && c.on, T('多頻段壓縮'), ui.sw(c.on, v => set(x => { x.comp.on = v; if (v) x.on = true; })), ...compKids,
            { key: 'prodsp.comp', at: 'out', summary: `${hz(c.lo)} / ${hz(c.hi)}`, idle: why('') }));
          box.append(h('div', { class: 'dsp-row dsp-opt prodsp-auto', 'data-at': 'out' }, h('div', { class: 'dsp-opt-t' }, h('span', { class: 'dsp-opt-n' }, T('自動防削波')),
            h('small', { class: 'muted' }, T('De-Asspy 的處理讓聲音變大時，自動壓低以免削波。'))), ui.sw(s.autoPreamp, v => set(x => { x.autoPreamp = v; }))));
        },
      });

      /* a small dialog (MIKU's modal look) */
      const dialog = (title, body, foot) => {
        const scrim = h('div', { class: 'modal-scrim prodsp-scrim' });
        const close = () => { scrim.remove(); document.removeEventListener('keydown', esc, true); };
        const esc = e => { if (e.key === 'Escape') { e.stopPropagation(); scrim.dispatchEvent(new Event('cancel')); } };
        scrim.append(h('div', { class: 'modal prodsp-dialog' }, h('div', { class: 'modal-head' }, h('h2', null, title)), h('div', { class: 'modal-body' }, ...body), foot ? h('div', { class: 'prodsp-foot' }, ...foot) : null));
        document.body.append(scrim); document.addEventListener('keydown', esc, true);
        return { scrim, close };
      };
      const scanHelp = () => {
        let d = null;
        d = dialog(T('iPhone 掃描頭型（進階）'), [
          h('p', null, T('1. 用有 Face ID 的 iPhone 和 3D 掃描 App 掃你的頭和兩邊耳朵，匯出 3D 網格（OBJ 或 STL）。耳朵的細節要清楚。')),
          h('p', null, T('2. 在電腦上用開源的 Mesh2HRTF 做聲學模擬，算出 SOFA 檔（要跑好幾個小時）。')),
          h('p', null, T('3. 回到這裡按「匯入 SOFA」。')),
          h('p', { class: 'muted' }, T('提醒：手機掃描的耳廓細節常常不夠，前後方向反而可能更容易混淆。多數人用內建頭型配合「幫我挑」就很準。'))],
          [h('button', { class: 'btn', onclick: () => d.close() }, T('知道了'))]);
        d.scrim.addEventListener('cancel', () => d.close());
      };

      /* an imported SOFA file: converted here (prodsp-hrtf.js), saved by the module */
      const importSofa = async () => {
        try {
          const r = await api.rpc('pickSofa'); if (!r || !r.data) return;
          const bin = atob(r.data), buf = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
          const out = await DeAsspyHrtf.fromSofa(buf.buffer);
          let b64 = ''; for (let i = 0; i < out.bytes.length; i += 0x8000) b64 += String.fromCharCode.apply(null, out.bytes.subarray(i, i + 0x8000));
          const saved = await api.rpc('importHead', { name: r.name, data: btoa(b64) });
          heads = saved.heads || heads;
          s.space.head = saved.id; s.space.on = true; s.on = true; send();
          toast(T`已匯入 ${r.name}（${out.directions} 個方向）`);
          redrawPanel();
        } catch (e) { console.error('[prodsp]', e); toast(T`匯入失敗：${e.message || e}`); }
      };
      const redrawPanel = () => { try { typeof Dsp !== 'undefined' && Dsp.render && Dsp.render(); } catch { } };
      // the playback in use changes (another core, output mode, Web Audio <-> native): ask the host again whether the stage
      // runs there (ready / blocked) and redraw an open panel, which otherwise kept the old answer until a reload
      const where = () => [App.settings.audioCore || 'miku', App.settings.outputMode || '', (App.state && App.state.signal && App.state.signal.mode) || ''].join('|');
      let was = where(), recheckT = 0;
      const recheck = () => {
        if (where() === was) return;
        was = where();
        clearTimeout(recheckT);
        recheckT = setTimeout(async () => {
          // only the answer: the settings on the page stay (an edit not sent yet is not put back)
          const old = ready + '|' + blocked;
          try { const r = await api.rpc('get'); ready = r.ready !== false; blocked = r.blocked || null; } catch (e) { console.error('[prodsp]', e); return; }
          if (old !== ready + '|' + blocked && (typeof Drawer === 'undefined' || Drawer.open === 'dsp')) redrawPanel();
        }, 150);
      };
      if (typeof Host !== 'undefined' && Host.on) { Host.on('settings', () => setTimeout(recheck)); Host.on('state', () => setTimeout(recheck)); }

      /* 「幫我挑」: the heads against each other, two at a time, on what is playing. The candidates only preview (never
       * saved); closing, or a choice not applied, puts the settings back as they were. A and B are shuffled each round. */
      const pickHead = async () => {
        await loadHeads();
        const ids = heads.map(x => x.id);
        if (ids.length < 2) return;
        const orig = JSON.parse(JSON.stringify(s));
        const preview = id => api.rpc('preview', { settings: { ...orig, on: true, space: { ...orig.space, on: true, head: id } } }).catch(e => console.error('[prodsp]', e));
        const pairs = []; for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) pairs.push(Math.random() < 0.5 ? [ids[i], ids[j]] : [ids[j], ids[i]]);
        for (let i = pairs.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pairs[i], pairs[j]] = [pairs[j], pairs[i]]; }
        const rounds = pairs.slice(0, 10), score = Object.fromEntries(ids.map(x => [x, 0]));
        let round = 0, playing = 0, done = false;
        const name = id => (heads.find(x => x.id === id) || {}).name || id;
        const body = h('div', { class: 'prodsp-pick' }), foot = h('div', { class: 'prodsp-pick-foot' });
        const d = dialog(T('挑一個最像在你面前的頭型'), [h('p', { class: 'muted' }, T('播放一首熟悉、人聲清楚的歌，戴上耳機。每一回合切換 A 和 B 聽聽看，選人聲比較像在你面前、在頭外面、聽起來自然的那個。')), body], [foot]);
        const restore = () => api.rpc('set', { settings: orig }).catch(e => console.error('[prodsp]', e));
        // a new song or another output ends the test: the candidates were heard on this song, on this device
        const where = () => [App.state && App.state.trackId, App.settings.deviceId, App.settings.outputMode].join('|');
        const at = where(), offs = [];
        const moved = () => { if (!done && where() !== at) { finish(null); toast(T('換歌或換輸出了，已還原原本的設定')); } };
        offs.push(Host.on('state', moved), Host.on('settings', moved), Host.on('devicesChanged', () => { if (!done) { finish(null); toast(T('換歌或換輸出了，已還原原本的設定')); } }));
        const finish = applyId => {
          if (done) return;
          done = true; d.close(); offs.forEach(f => f());
          if (applyId) { s = { ...orig, on: true, space: { ...orig.space, on: true, head: applyId } }; send(); } else { s = orig; restore(); }
          redrawPanel();
        };
        d.scrim.addEventListener('cancel', () => finish(null));
        const draw = () => {
          body.textContent = ''; foot.textContent = '';
          if (round >= rounds.length) {
            const best = ids.slice().sort((a, b) => score[b] - score[a])[0];
            preview(best);
            body.append(h('div', { class: 'prodsp-pick-result' }, T`最適合你的是：${name(best)}`));
            foot.append(h('button', { class: 'btn', onclick: () => finish(best) }, T('套用')), h('button', { class: 'btn ghost', onclick: () => finish(null) }, T('還原')));
            return;
          }
          const [a, b] = rounds[round];
          const play = k => { playing = k; preview(k === 1 ? a : b); draw(); };
          const pick = w => { if (w === 1) score[a] += 1; else if (w === 2) score[b] += 1; else { score[a] += 0.5; score[b] += 0.5; } round++; playing = 0; draw(); if (round < rounds.length) play(1); };
          body.append(h('div', { class: 'prodsp-pick-round muted' }, T`第 ${round + 1} / ${rounds.length} 回合`),
            h('div', { class: 'chips prodsp-ab' },
              h('button', { class: 'chip' + (playing === 1 ? ' on' : ''), onclick: () => play(1) }, T('聽 A')),
              h('button', { class: 'chip' + (playing === 2 ? ' on' : ''), onclick: () => play(2) }, T('聽 B'))));
          foot.append(h('button', { class: 'btn', onclick: () => pick(1) }, T('A 比較好')), h('button', { class: 'btn ghost', onclick: () => pick(0) }, T('差不多')),
            h('button', { class: 'btn', onclick: () => pick(2) }, T('B 比較好')), h('span', { class: 'grow' }), h('button', { class: 'btn ghost', onclick: () => finish(null) }, T('取消')));
          if (!playing) play(1);
        };
        draw();
      };
      // the stage's state (delay, an IR that did not load) after a change
      api.on && api.on('status', st => { status = st || []; });
    },
  });
})();
