# Call Translator – ghi chú cho Claude

App Electron chạy cạnh cuộc gọi MS Teams (người dùng Việt, khách nói tiếng Anh). Trả lời người dùng bằng tiếng Việt.

## Cấu trúc
- `src/main.js` – tiến trình chính: thu âm thanh hệ thống (loopback, chỉ Windows), IPC, tự cập nhật (electron-updater), hồ sơ dự án.
- `src/local-stt.js` + `engine-host.js` + `stt-worker.js` + `stt-engine.js` – nhận giọng nói trên máy (transformers.js): Moonshine-base (Anh), Whisper-small (Việt, nút "🎤 Tôi nói").
- `src/ai.js` – gọi Claude (dịch Anh→Việt, gợi ý trả lời, dịch câu của người dùng sang Anh). Mặc định model `claude-opus-5-5`.
- `src/knowledge.js` – đọc thư mục dự án (pdf, docx, xlsx, msg, eml, txt…) làm ngữ cảnh.
- `src/renderer.js`, `index.html`, `styles.css` – giao diện. Câu mới nhất hiện trên cùng.
- Tốc độ dịch: `local-stt.js` cắt đoạn ngắn (nghỉ 0,45 s, hoặc 0,22 s sau khi đã nói 3 s, tối đa 7 s) để mỗi lần chỉ dịch một đoạn; `ai.js` dịch bằng `translateModel` (mặc định Haiku, cài đặt riêng) với ngữ cảnh 6 câu gần nhất; gợi ý trả lời chờ khách ngừng nói 1,4 s rồi gọi một lần (`process`/`suggest`, bỏ gợi ý cũ nếu khách nói tiếp).
- Lưu cuộc họp: `renderer.js` giữ `log` (khách/tôi, giờ, tiếng Anh, bản dịch); nút 💾 và thanh `#saveBar` (hiện khi bấm Dừng) gọi `window.api.exportLog` → `main.js` `log:export` (hộp thoại lưu .txt/.md).
- Cửa sổ là cửa sổ thường (không `alwaysOnTop`): bấm biểu tượng ở taskbar thì lên trước, chọn app khác thì app đó lên trước. Nút ghim 📌 mới bật `alwaysOnTop`, lưu ở `settings.pinned` (mặc định tắt).
- Chống giật máy: `getDisplayMedia` chỉ xin hình tối thiểu (320×180, 1 khung/giây) vì Windows bắt phải kèm hình khi lấy tiếng hệ thống; `stt-engine.js` giới hạn luồng ONNX (một nửa số nhân, tối đa 4); `main.js` đặt ưu tiên tiến trình thấp hơn bình thường; chữ chạy (interim) cập nhật mỗi 1,2 s.
- "Tôi nói" dịch trực tiếp: lúc đang ghi, `renderer.js` mỗi 3 s gửi tối đa 25 s âm thanh gần nhất (`me:interim`); `main.js` nhận giọng bằng Whisper (bỏ qua nếu lần trước chưa xong, `liveBusy`) rồi `assistant.translateLive` (model nhanh, huỷ lần dịch cũ, không ghi lịch sử) → sự kiện `me:live` (chữ Việt tạm) và `me:liveEn` (tiếng Anh tạm). Bấm Xong thì `me:voice` chốt bản cuối và thay bản tạm.
- Giao diện: `.cols` hai cột, trái dịch, phải gợi ý; cửa sổ hẹp (<760px) xếp dọc; cửa sổ mặc định 1000×720.
- Dịch ngay khi khách còn nói: `main.js` `clientInterim` (chữ tạm từ bộ nhận giọng, tối đa 1 lần/1,5 s, ≥4 từ) → `assistant.translateClientLive` → sự kiện `translation:interim` (dòng `#interimVi`); câu chốt (`handleUtterance`/`process`) huỷ và thay bản tạm. Tắt được ở Cài đặt (`liveClient`).
- Thuật ngữ riêng: `settings.glossary` (mỗi dòng `từ` hoặc `từ = nghĩa`) → `glossBlock` trong mọi prompt của `ai.js` và `keyterm` của Deepgram.
- Câu hay dùng: nút 💬 (`#btnPhrases`) mở cửa sổ riêng `phrases.html` (+ `phrases-win.js`, `phrases-preload.js`; IPC `phrases:open`/`phrases:pin` ở `main.js`: cửa sổ thường có thu nhỏ/phóng to/đóng, nút 📌 luôn nổi, đóng cửa sổ chính thì nó đóng theo), danh sách có sẵn ở `src/phrases.js` (`window.PHRASES`, 8 nhóm, 72 câu) + câu của người dùng lưu ở localStorage `ct.phrases`; bấm câu để sao chép, có ô tìm không dấu.
- Thông báo bản mới: khi `update:state` thành `ready` (và không đang nghe; nếu đang nghe thì hiện lúc bấm Dừng) `renderer.js` `offerUpdate` mở `#updModal` (ghi chú bản + "Khởi động lại để cập nhật" / "Để sau"), mỗi bản chỉ hỏi một lần.
- Biên bản: nút 📝 (`#btnSummary`, `#saveSum`) → IPC `meeting:summary` → `assistant.summarize` (model chính) stream `summary:delta`/`summary:done` vào modal `#sumModal` (sao chép / lưu file).
- Gợi ý trả lời: mỗi lần chỉ 2 câu (không phải 3) — câu 1 ngắn gọn, đi thẳng trọng tâm, nói được liền (tối đa ~8 từ); câu 2 mới đầy đủ hơn (1-3 câu, hỏi lại/đề xuất bước tiếp theo) (`suggestSystem`, `parseLines` trong `ai.js`). Chờ khách ngừng nói `SUGGEST_DELAY_MS` = 2.2 s rồi mới gọi (tăng từ 1.4 s để câu khách nói trọn vẹn hơn, gợi ý đúng trọng tâm hơn). `this.clientTurn` gộp HẾT câu khách nói trong một lượt (kể cả khi khách dừng giữa chừng để nghĩ rồi nói/hỏi tiếp, vẫn tính là cùng lượt) làm nội dung gửi cho AI gợi ý — chỉ reset về rỗng khi mình đã trả lời xong (`translateMine`/`addMyReply` push lịch sử 'Me' xong thì xoá `clientTurn`), hoặc khi Dừng cuộc gọi (`stop()`). Nhờ vậy nếu khách nói nhiều câu rời rạc rồi mới hỏi, gợi ý vẫn dựa trên toàn bộ nội dung vừa nói chứ không chỉ câu cuối. Gợi ý cũ không mất khi khách nói câu mới: `renderer.js` `renderSuggestions(list, id)` so `id` để biết là bộ mới, cất bộ gợi ý TRƯỚC (đã hoàn chỉnh) vào `sugHistory` (tối đa 3 bộ, mới nhất trên) hiển thị mờ bên dưới `#suggestions` trong `#sugHistory`, vẫn bấm copy được; xoá cuộc họp (`btnClear`) thì xoá luôn lịch sử này. Cột gợi ý dùng chung rule cuộn `.conv, .suggestions { overflow-y:auto }` nên dài thì tự có thanh cuộn như cột dịch.
- Bộ nhận giọng (`settings.sttEngine`, mặc định `auto`, người dùng cũ được chuyển một lần qua `sttAutoMigrated`): `auto` = có Groq key thì dùng Groq, bộ dự phòng trên máy (card đồ hoạ nếu có, không thì CPU) nạp sẵn ở nền để chuyển ngay khi Groq lỗi/hết hạn mức, không có key thì chỉ chạy trên máy; nhãn `engine` đầu cửa sổ cập nhật theo sự kiện `mode`. Ba chế độ cụ thể: `local` (Moonshine trên máy, mặc định), `groq` (`src/groq-stt.js`: kế thừa `LocalSTT`, gửi từng đoạn WAV lên Groq Whisper-large-v3-turbo; không có chữ chạy tạm nên cũng không có dịch tạm của khách; đoạn cắt 4–9 s để vừa hạn mức miễn phí; 429 thì thử lại một lần, vẫn lỗi/hết hạn mức/mất mạng thì tự chuyển sang bộ nhận giọng trên máy qua `getLocalHost`, 2 phút sau thử Groq lại; lỗi key thì ở máy cả phiên), `deepgram` (streaming, tính phí). Thuật ngữ riêng được đưa vào `prompt` của Groq.
- Card đồ hoạ: `main.js` `gpuWanted` (chỉ Windows, `settings.useGpu`): đọc tên card bằng PowerShell, chỉ card rời (NVIDIA/Radeon RX/Pro/Arc) mới thử; đặt `gpuState='trying'` trước khi nạp (app sập vì driver thì lần sau thành `bad`, tự bỏ qua card), nạp xong thành `ok`/`bad`. `stt-engine.js` `loadGpu` chạy Moonshine fp16 qua DirectML (`device:'dml'`); lỗi lúc nạp hoặc lúc nhận giọng đều quay về CPU q8. Chỉ Moonshine (nghe khách); Whisper tiếng Việt vẫn CPU. Cần `encoder/decoder_model_*_fp16.onnx` trong `scripts/download-models.js` (bộ cài to thêm khoảng 200 MB). Chưa thử được trên Windows thật.
- `src/settings.js` – lưu cài đặt, key mã hoá bằng safeStorage.

## Kéo đổi độ rộng 2 cột
- Thanh `#colsSplit` giữa `#convPanel` và `#sugPanel` (chỉ khi `.cols` nằm ngang, ẩn ở cửa sổ hẹp). Kéo bằng pointer events, đổi `flex-grow` của cột trái (không đổi `flex-basis`, cả hai basis đều 0 theo CSS) để tỉ lệ ra đúng mọi lần, không lệch dần qua các lần tải lại; lưu phần trăm ở localStorage `ct.colsLeft` (20–80%), áp lại khi mở trang.

## Nguồn âm thanh của khung "Khách nói"
- Trên Windows, `renderer.js` `loadSources()` chỉ đưa ra một lựa chọn: âm thanh hệ thống (loopback qua `getDisplayMedia`, tiếng khách phát ra loa/tai nghe qua Teams). KHÔNG liệt kê micro trong `#sourceSel` ở đây nữa: tránh người dùng lỡ chọn micro phòng, khiến giọng của chính họ bị dịch lẫn vào khung "Khách nói → Bản dịch".
- Micro của người dùng chỉ được dùng riêng, chủ động, qua nút "🎤 Tôi nói" (ghi âm khi bấm, dừng khi bấm lại) — không liên quan tới khung bên trái.
- macOS vẫn liệt kê thiết bị âm thanh vào (vì loopback ở macOS cần chọn thiết bị ảo như BlackHole từ danh sách microphone).

## Chạy từ mã nguồn
`npm install && npm run models && npm start` (mô hình tải từ huggingface.co vào `models/`, đóng gói qua `extraResources`).
`sharp` được thay bằng stub (`scripts/stub-sharp.js`, chạy ở postinstall).

## Phát hành bản mới
1. Tăng `version` trong `package.json`.
2. Commit, push `main`.
3. Chạy workflow: `gh api -X POST repos/tin91h-2426/Away_CallTranslator/actions/workflows/release.yml/dispatches -f ref=main`
   (phiên cloud không push được tag, nên dùng workflow_dispatch; workflow tự tạo release `v<version>`).
4. Theo dõi tới khi xong, kiểm tra release có `CallTranslator-Setup-<version>.exe`, `.blockmap`, `latest.yml`.
Các máy đã cài tự cập nhật khi mở app.

## Dùng Groq thay Claude (không có key Anthropic, hoặc Claude hết hạn mức)
- `settings.aiProvider`: `'auto'` (mặc định, khuyên dùng), `'anthropic'` (chỉ Claude), `'groq'` (chỉ Groq). Khi có key, `Assistant` (`ai.js`) luôn tạo `Anthropic` client (để chế độ auto dùng được khi cần); `pickProvider()` quyết định mỗi lần gọi: auto + có key Claude + không trong thời gian tạm lánh → `'anthropic'`; auto + (không có key Claude, hoặc đang tạm lánh sau một lần hết hạn mức) + có key Groq → `'groq'`; không có key nào cả thì vẫn trả `'anthropic'` để lỗi hiện ra rõ ràng là thiếu key gì.
- Hai hàm chạy trên mỗi câu khách nói — `translate()` và `suggest()` — có tự phục hồi: gọi Claude trước; nếu Claude lỗi kiểu hết hạn mức/quá tải (`quotaLike()`: `RateLimitError`, HTTP 429/529/5xx, hoặc thông điệp chứa "rate limit"/"overloaded"/"quota") và CHƯA có chữ nào trả về (biến `started`), tự gọi lại chính nó qua Groq ngay, không báo lỗi cho người dùng, và đặt `groqCooldownUntil` (2 phút) để các lượt gọi sau (kể cả `translateLive`, `translateMine`, `summarize`, `askDocs`, vốn chỉ dùng `pickProvider()` mặc định, không tự phục hồi riêng) đi thẳng qua Groq, không mất công thử Claude trước. Nếu provider bị ép cứng (`'anthropic'`/`'groq'`) thì không tự chuyển, báo lỗi thẳng.
- Mọi lời gọi AI đi qua `streamChat({..., forceProvider})` — lớp chung trả về cùng hình dạng (`.on('text',cb)`, `.finalMessage()`, `.abort()`) cho cả hai nhà cung cấp.
- `src/groq-chat.js` (`groqChatStream`): gọi API tương thích OpenAI của Groq (`/openai/v1/chat/completions`, `stream:true`), tự phân tích SSE (`data: {...}`), gom `usage` (`stream_options.include_usage`), dịch lỗi HTTP (401/403/404/429) sang tiếng Việt. Dùng CHUNG key Groq đã nhập cho bộ nhận giọng (`settings.groqKey`) — không cần lấy thêm key nào khác.
- Model Groq: `settings.groqModel`/`groqTranslateModel`, mặc định `openai/gpt-oss-120b` (đã xác nhận có thật trên tài khoản Groq của người dùng qua ví dụ curl họ gửi); là ô nhập tự do trong Cài đặt (không phải danh sách cứng) để người dùng tự đổi nếu Groq đổi/bỏ model, xem danh sách hiện tại ở console.groq.com/docs/models.
- Groq KHÔNG hỗ trợ đánh dấu cache (`cache_control`) hay fallback phía server như Anthropic: vẫn gửi đủ ngữ cảnh dự án mỗi lần gọi, chỉ không được giá rẻ hơn cho các lần sau; và không phân biệt `effort` (tham số bị bỏ qua phía Groq).
- Giao diện: mục "AI dịch / gợi ý trả lời" trong Cài đặt (`#setAiProvider`, 3 lựa chọn). Auto hiện cả 2 khối (`#anBox` + `#aiGroqBox`, nên điền cả hai key để tự chuyển mượt); mỗi provider ép cứng chỉ hiện khối key tương ứng. `main.js` `needAiKey(cfg)` kiểm tra: auto cần ít nhất một trong hai key, ép cứng thì cần đúng key của bên đó.
- `tools/obf.js`: đã thêm `groq-chat.js` vào danh sách mã hoá (`NODE_FILES`) và `reservedStrings`. Đã thử lại nhiều lần (kể cả sau khi thêm pickProvider/tự phục hồi): obfuscate xong, parse đúng, toàn bộ 5 kịch bản (tự chuyển khi hết hạn mức, bỏ qua Claude khi đã tạm lánh, không có key Claude, không có key nào, ép cứng Claude thì không tự chuyển) đều đúng bằng `fetch`/Anthropic SDK giả lập.
- Chưa thử với key Groq thật, key Anthropic thật hay hết hạn mức thật (chỉ thử bằng `fetch` giả lập đúng khuôn dạng SSE của Groq và lỗi `Anthropic.RateLimitError` giả lập đúng chữ ký constructor của SDK).

## Chống xem / dịch ngược mã nguồn
- Bộ cài đóng gói bằng `asar` (`build.asar: true` trong `package.json`): mã nguồn nằm trong một file lưu trữ, không còn là các file rời để mở trực tiếp.
- `tools/obf.js` (chạy ở bước build của CI, sau `npm ci`, trước `electron-builder`, KHÔNG BAO GIỜ commit kết quả) mã hoá (obfuscate bằng `javascript-obfuscator`) từng file trong `src/*.js` ngay tại chỗ: đổi tên biến, mã hoá chuỗi, làm rối code. Tên file module (`main.js`, `stt-engine.js`…) được giữ nguyên dạng chuỗi (`reservedStrings`) để `require()` động (`engine-host.js`/`stt-worker.js` nạp `stt-engine.js` bằng `path.join`) và `audioWorklet.addModule('audio-worklet.js')` vẫn tìm đúng file.
- File phía tiến trình chính/preload/worker (`target:'node'`) và file phía renderer/worklet (`target:'browser'`) dùng cấu hình riêng; `selfDefending` chỉ bật cho phía renderer (phía Node bật có thể vỡ khi chạy trong module system của Electron).
- Repo (và `npm start` chạy từ mã nguồn) luôn giữ mã rõ ràng; chỉ bản cài từ CI mới bị mã hoá. Đã thử obfuscate rồi chạy lại toàn bộ (worker nhận giọng, `settings.js`, `ai.js`, cửa sổ renderer và cửa sổ Câu hay dùng qua Electron thật) — chạy đúng. Build thật trên Windows (asar + worker_threads cùng lúc) thì chưa thử được ở máy này.
- `models/` (các file `.onnx` lớn) nằm ở `extraResources`, không vào `asar`, không bị đụng tới: không có mã để mà mã hoá, và việc giữ ngoài archive giúp app đọc nhanh hơn.

## Bản quyền
- 30 ngày dùng thử tính từ `localStorage['ct.t0']` (đặt lần đầu mở app); hết hạn mà chưa có khoá thì nút "▶ Bắt đầu nghe" (`toggle()` trong `renderer.js`) bị chặn, tự mở Cài đặt và báo lỗi — không giới hạn gì khác (vẫn xem/sửa Cài đặt, Câu hay dùng… bình thường).
- Khoá dạng `CT1-<payload mã hoá>.<chữ ký>`, ký ECDSA P-256 ngoại tuyến (y hệt cách của BSTpdf); `LIC_PUB` trong `renderer.js` là nửa công khai ECDSA. Nửa bí mật ECDSA (`calltranslator-private-key.json`) do chủ dự án giữ, không bao giờ đưa vào repo. Tạo khoá bằng `tools/keygen.html` (không nằm trong bản cài, không đưa vào `tools/obf.js`).
- Khác BSTpdf: payload (tên khách, hạn dùng, số khoá) còn được **mã hoá AES-GCM** trước khi ký (khoá đối xứng `LIC_AES`, nhúng sẵn trong cả `renderer.js` và `keygen.html`, phải khớp nhau) — dán khoá vào giải mã base64 trực tiếp chỉ ra chuỗi byte ngẫu nhiên, không đọc được tên khách/hạn dùng; vẫn không tự tạo được khoá giả vì còn phải qua chữ ký ECDSA.
- Sổ khoá đã cấp trong `tools/keygen.html` (mục 4) cũng mã hoá AES-GCM ở localStorage (`ctkeygen.ledger.enc`), bằng khoá riêng `deriveLedgerKey()` suy ra từ (băm SHA-256) chính nội dung file khoá bí mật — khác `LIC_AES` ở trên. Ai mở được `keygen.html` mà không có đúng file khoá bí mật thì không đọc/sửa được sổ (UI khoá — `#lkLock`/`#lkBody`); nạp sai file khoá (dù vẫn là một khoá ECDSA hợp lệ khác) thì giải mã sổ thất bại và chỉ thấy sổ rỗng, không lộ dữ liệu thật. Không ngăn được việc xoá trắng toàn bộ `localStorage` (như xoá một tệp bất kỳ) — vẫn nên bấm Xuất Excel sau mỗi lần cấp khoá để có bản sao lưu riêng.
- UI: mục "Bản quyền" trong Cài đặt (`#licStatus`, `#licKey`, `#licActivate`/`#licRemove` trong `index.html`; `licLoad()`/`licFree()`/`renderLicStatus()` trong `renderer.js`) — dán khoá, bấm Kích hoạt; trạng thái lưu ở `localStorage['ct.lic']`.
- Khác BSTpdf: Call Translator không có bản web (chỉ chạy qua Electron), nên không cần phân biệt `DESK`/web — luôn áp dụng.

## Lưu ý
- Bộ cài NSIS per-user, không cần admin. Build chỉ chạy được trên Windows (CI), Linux chỉ thử được `--win zip`.
- Repo công khai: không đưa tên khách hàng, dự án thật, đường dẫn máy người dùng vào mã, ảnh chụp hay commit.
- Tên repo công việc luôn bắt đầu bằng `Away_`.
