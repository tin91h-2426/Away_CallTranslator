# BSTcall Translator: dịch cuộc gọi Teams tiếng Anh sang tiếng Việt

Đây là cửa sổ nổi luôn nằm trên cùng, nghe giọng khách nói qua Teams, rồi:
1. hiện câu tiếng Anh khách vừa nói,
2. dịch sang tiếng Việt,
3. gợi ý 3 câu trả lời tiếng Anh (bấm vào là copy).

## Cài trên Windows (không cần quyền admin)
1. Tải `BSTcallTranslator-Setup-x.y.z.exe` (mục Releases trên GitHub, hoặc file được gửi cho bạn).
2. Bấm đúp để cài. App được cài cho riêng tài khoản của bạn, **không cần quyền admin**, và tạo lối tắt trên Desktop.
   Nếu Windows hiện "Windows protected your PC", bấm **More info → Run anyway**
   (cảnh báo này xuất hiện vì file chưa được ký số, không phải lỗi).
3. Nếu đang dùng bản zip cũ: xoá thư mục cũ đi. Key và hồ sơ dự án vẫn được giữ nguyên.
   Nếu app gặp lỗi, sẽ hiện bảng báo lỗi kèm đường dẫn file log. Hãy chụp màn hình bảng đó gửi lại.

### Tự cập nhật
- Mỗi lần mở, app tự kiểm tra bản mới, tải về ở chế độ nền (chỉ tải phần thay đổi), rồi hiện thanh
  **"✅ Bản x.y.z đã sẵn sàng → Khởi động lại để cập nhật"**. Nếu không bấm, app tự cập nhật ở lần tắt tiếp theo.
- Nút **🔄** trên thanh đầu để kiểm tra bản mới bằng tay. Khi có bản mới tải xong, nút có chấm xanh.
- Key, hồ sơ dự án và cài đặt được giữ nguyên qua các lần cập nhật.
4. Lần đầu chạy, app mở bảng **Cài đặt**. Nhập vào:
   - **Anthropic API key**: đây là key duy nhất cần có.
   - **Bộ nhận giọng nói**: để mặc định "Chạy trên máy". Phần nghe giọng chạy ngay trên máy,
     miễn phí, không cần key và không gửi âm thanh lên mạng. Chỉ chữ được gửi lên Claude để dịch.
   - **Giới thiệu công việc của bạn**: giúp gợi ý trả lời sát với công việc hơn.
   Key được mã hoá và lưu riêng cho tài khoản Windows của bạn.

## Dùng khi gọi
1. Mở Teams như bình thường.
2. Trong app chọn nguồn **🔊 Âm thanh hệ thống**, rồi bấm **▶ Bắt đầu nghe**.
   Lần đầu bấm mất vài giây để nạp bộ nhận giọng nói, những lần sau bật ngay.
3. Gọi điện. Khi khách nói, thanh xanh cạnh ô nguồn sẽ nhảy, và bản dịch hiện ra sau khoảng 1–2 giây.

### Lưu ý quan trọng để app nghe được giọng khách
- App nghe **tất cả âm thanh phát ra loa hoặc tai nghe mặc định của Windows**, trong đó có giọng khách trên Teams.
  Giọng của bạn không phát ra loa nên app không dịch câu bạn nói.
- Trong Teams → Settings → Devices → **Speaker**, hãy chọn cùng thiết bị với loa/tai nghe mặc định của Windows
  (hoặc chọn "Default"). Nếu Teams phát ra một tai nghe khác với thiết bị mặc định, app sẽ không nghe thấy gì.
- Nên tắt nhạc và YouTube trong lúc gọi, vì app sẽ dịch cả những âm thanh đó.
- Muốn thử khi chưa có cuộc gọi: gõ một câu tiếng Anh vào ô dưới cùng rồi bấm **Khách nói**.

## Bạn muốn nói gì đó: nút 🎤 Tôi nói
1. **Tắt mic trên Teams** (để khách không nghe tiếng Việt).
2. Bấm **🎤 Tôi nói**, hoặc phím tắt **Ctrl+Shift+Space** (dùng được cả khi đang ở cửa sổ Teams). Nút chuyển sang màu đỏ.
3. Nói câu bằng **tiếng Việt** vào micro, nói xong bấm lại nút (hoặc phím tắt).
4. Khoảng 2–3 giây sau, câu **tiếng Anh** hiện chữ to màu xanh ở đầu ô "Gợi ý trả lời".
5. **Bật lại mic Teams** và đọc câu đó cho khách.

Ghi chú:
- Có thể gõ câu tiếng Việt vào ô dưới cùng rồi nhấn **Enter** (hoặc bấm Tôi nói) thay cho nói.
- Phần nghe tiếng Việt cũng chạy ngay trên máy, không cần key. App tự nạp bộ nghe này vài giây sau khi mở.
- Nếu nghe sai vài chữ cũng không sao: Claude dựa vào ngữ cảnh cuộc gọi để hiểu đúng ý.
  Dòng "Bạn nói: …" dưới câu tiếng Anh cho bạn xem app đã nghe được gì.
- Câu tiếng Anh của bạn được lưu vào hội thoại, nên các gợi ý sau sẽ sát hơn.

## Hồ sơ dự án: để AI hiểu dự án và gợi ý trả lời sát hơn
1. Ở dòng **Dự án** chọn **+ Tạo hồ sơ mới…** (hoặc bấm ✏️ để sửa hồ sơ đang chọn).
2. Đặt tên, ví dụ "Anh John – Lot 5", và ghi vài dòng về khách hàng và dự án:
   khách là ai, hay hỏi gì, đã thống nhất gì.
3. Bấm **+ Thêm thư mục** để chọn thư mục dự án trên máy. App đọc các file **PDF, Word, Excel, CSV, txt, md, email .msg/.eml**
   (kể cả thư mục con), ưu tiên file mới sửa gần đây.
4. Bấm **Lưu**. Dòng "📚 AI đang dùng N file" hiện ra, bấm vào để xem file nào đã đọc và file nào bị bỏ qua.
5. Trước mỗi cuộc gọi, chọn đúng hồ sơ của khách đó. Gợi ý trả lời sẽ dựa vào tài liệu dự án
   (kích thước, mã cửa, ngày phát hành, RFI…), và ghi tên file nguồn bên dưới (📄) để bạn kiểm tra.

Đưa dữ liệu vào thư mục dự án:
- **Revit:** mở schedule (cửa, cửa sổ, phòng…) → *File → Export → Reports → Schedule* → lưu file .txt vào thư mục dự án.
  App không đọc trực tiếp được file .rvt.
- **Email Outlook:** kéo email thả vào thư mục dự án (tạo ra file .msg).
- **Chat Teams:** copy đoạn chat rồi dán vào một file .txt trong thư mục dự án.
- PDF dạng ảnh scan không có chữ nên không đọc được.
- Sửa hoặc thêm file xong, bấm vào dòng "📚 AI đang dùng…" → **🔄 Đọc lại**.

Chi phí: mỗi lần gợi ý sẽ gửi kèm tài liệu (tối đa khoảng 100 nghìn token). App dùng bộ nhớ đệm của Claude nên chỉ lần đầu
tốn nhiều, các lần sau rẻ hơn khoảng 10 lần. Muốn tiết kiệm hơn thì chỉ chọn thư mục cần thiết, không chọn cả ổ đĩa.

## macOS
Electron chỉ hỗ trợ bắt âm thanh hệ thống trực tiếp trên Windows. Trên Mac cần cài thiết bị âm thanh ảo
**BlackHole**, việc này **phải có quyền admin một lần**. Sau đó chọn "BlackHole" làm nguồn trong app,
và tạo một Multi-Output Device (gồm loa + BlackHole) làm đầu ra của Teams.

## Chi phí ước tính
- Nhận giọng nói: miễn phí (chạy trên máy). Trong cài đặt có tuỳ chọn Deepgram online
  (cần key riêng), nên thử nếu khách nói giọng nặng mà bộ trên máy nghe sai nhiều.
- Claude dịch và gợi ý: tuỳ model (đổi trong Cài đặt). Haiku 5.5 rẻ nhất, Opus 5.5 chính xác nhất.

## Sửa code / build lại (dành cho dev)
```
npm install
npm start           # chạy thử
npm run dist:win    # tạo dist/CallTranslator-portable.exe
```
