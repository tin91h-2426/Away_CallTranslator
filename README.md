# BSTcall Translator

Cửa sổ nổi chạy cạnh Microsoft Teams (hoặc Zoom, Meet…), dành cho người Việt gọi điện với khách nói tiếng Anh:

- **Khách nói → bản dịch tiếng Việt** theo thời gian thực
- **Gợi ý 3 câu trả lời tiếng Anh**, dựa trên tài liệu dự án trên máy bạn (PDF, Word, Excel, email, bảng thống kê Revit…)
- **🎤 Tôi nói**: nói tiếng Việt, app đưa ra câu tiếng Anh để bạn đọc cho khách
- Phần nghe giọng nói chạy ngay trên máy (miễn phí, âm thanh không gửi lên mạng). Chỉ cần **1 Anthropic API key**.
- Cài không cần quyền admin, tự cập nhật khi có bản mới.

![Giao diện](screenshot.png)

## Tải về
Vào mục **[Releases](../../releases/latest)** → tải `BSTcallTranslator-Setup-x.y.z.exe` → bấm đúp để cài.
Windows có thể cảnh báo vì file chưa được ký số: bấm **More info → Run anyway**.

Hướng dẫn sử dụng chi tiết: [HUONG-DAN.md](HUONG-DAN.md)

## Phát hành bản mới (dành cho người phát triển)
1. Sửa `version` trong `package.json` (vd. `1.2.0`), commit và push lên `main`.
2. Vào tab **Actions** → **Build & release** → **Run workflow** (hoặc push tag `v1.2.0`).
3. GitHub Actions build bộ cài Windows và đăng lên Releases. App đã cài sẽ tự tải bản mới và báo khởi động lại.

Chạy thử từ mã nguồn: `npm install && npm run models && npm start`
