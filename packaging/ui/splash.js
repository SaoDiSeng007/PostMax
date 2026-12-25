// 后端未就绪时的加载 / 报错页逻辑。
// 报错文本由 Rust 通过 URL query 参数传入，这里只用 textContent 写入，不拼 HTML、不用 eval。
window.__postmaxError = function (message) {
  document.getElementById('tip').textContent = '启动失败';
  document.getElementById('bar').style.display = 'none';
  var box = document.getElementById('err');
  box.textContent = message;
  box.style.display = 'block';
};

(function () {
  var params = new URLSearchParams(window.location.search || '');
  var msg = params.get('error');
  if (msg) window.__postmaxError(msg);
})();
