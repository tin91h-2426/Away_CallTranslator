// Bản thay thế rỗng cho thư viện ảnh "sharp". App chỉ xử lý âm thanh nên không cần.
module.exports = function sharp() {
  throw new Error('Xử lý ảnh không được hỗ trợ trong app này.');
};
