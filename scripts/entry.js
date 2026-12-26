{
  const notice = document.createElement("p");
  notice.setAttribute("role","status");
  const panel = document.querySelector(".login-panel");
  panel.append(notice);
  if (!("serviceWorker" in navigator)) {
    notice.textContent = "此瀏覽器使用相容版，無法啟用新版離線功能。";
  } else {
    notice.textContent = "目前使用相容版，正在檢查新版。";
    const ready = () => {
      if (!navigator.serviceWorker.controller || notice.querySelector("button")) return;
      notice.textContent = "新版已就緒。請在輸入帳密前切換。";
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "開啟新版";
      const fields = [...document.querySelectorAll("#loginForm input")];
      const update = () => {
        button.disabled = fields.some(input=>input.value);
        notice.firstChild.textContent = button.disabled
          ? "請先清空登入欄位，再切換新版。"
          : "新版已就緒。請在輸入帳密前切換。";
      };
      fields.forEach(field=>field.addEventListener("input",update));
      button.onclick = () => {
        update();
        if (button.disabled || !document.getElementById("loginGate").offsetWidth) return;
        location.reload();
      };
      notice.append(button);
      update();
    };
    navigator.serviceWorker.addEventListener("controllerchange",ready);
    ready();
  }
}
