const $ = (selector) => document.querySelector(selector);
const panel = $("#panel");
const tabs = ["Thông báo", "Nhắc học tập", "Điểm", "Bình chọn"];
const roleNames = {
  teacher: "Giáo viên",
  admin: "Quản trị",
  family: "Học sinh/Phụ huynh",
  committee: "Ban phụ huynh",
};
const permissionLabels = {
  "timetable.view": "Xem thời khóa biểu",
  "timetable.manage": "Quản lý thời khóa biểu (thêm/sửa/xóa/nhập từ mẫu)",
  "students.view": "Xem danh sách học sinh",
  "students.manage": "Quản lý học sinh, cấp lại mật khẩu",
  "subjects.manage": "Quản lý môn học",
  "posts.view": "Xem thông báo và điểm",
  "posts.create": "Tạo thông báo/nhắc học tập",
  "posts.manage": "Sửa, ẩn, ghim và xóa nội dung",
  "grades.create": "Tạo thông báo điểm",
  "contacts.view": "Xem liên hệ gia đình trong lớp",
  "class.manage": "Quản lý lớp và lưu trữ",
};
let tab = tabs[0];
let classId = null;
let state = null;
let recentAccounts = [];
let messagePeerId = null;
let installPrompt = null;
let busy = false;
let busyOverlay = null;
let lastRefreshedAt = null;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

function setBusy(value) {
  const shell = $(".app-shell");
  shell.inert = value;
  shell.setAttribute("aria-busy", String(value));
  if (value) {
    busyOverlay = el(document.body, "div", "Đang xử lý. Vui lòng chờ…");
    busyOverlay.className = "busy-overlay";
    busyOverlay.setAttribute("role", "status");
    busyOverlay.setAttribute("aria-live", "polite");
  } else {
    busyOverlay?.remove();
    busyOverlay = null;
  }
}

function run(fn, withOverlay = true) {
  return async (event) => {
    event?.preventDefault();
    if (busy) return;
    if (withOverlay) busy = true;
    $("#error").textContent = "";
    $("#notice").textContent = "";
    if (withOverlay) setBusy(true);
    try {
      await fn(event);
    } catch (error) {
      if (!state) {
        panel.replaceChildren();
        panel.removeAttribute("aria-busy");
      }
      const errorBox = $("#error");
      errorBox.replaceChildren(document.createTextNode(error.message || "Đã có lỗi xảy ra. Vui lòng thử lại."));
      if (error.status === 403)
        button(errorBox, "Đăng xuất", async () => {
          await api("logout");
          login();
          setNotice("Đã đăng xuất thành công.");
        }, false, "logout-button");
      $("#error").scrollIntoView({ block: "nearest" });
    } finally {
      if (withOverlay) {
        busy = false;
        setBusy(false);
      }
    }
  };
}

async function api(action, fields = {}) {
  let response;
  try {
    response = await fetch("/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...fields, ...(classId ? { classId } : {}), action }),
    });
  } catch {
    throw Error("Không thể kết nối máy chủ. Hãy kiểm tra mạng rồi thử lại.");
  }
  if (response.status === 401 && action === "state") {
    login();
    return null;
  }
  if (response.status === 401 && action !== "login") login();
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw Object.assign(
      Error(result.error || "Không thể xử lý yêu cầu. Vui lòng thử lại."),
      { status: response.status },
    );
  }
  return action === "download" ? response.blob() : response.json();
}

function el(parent, tag, text = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.append(node);
  return node;
}

function button(parent, text, fn, active = false, extraClass = "") {
  const node = el(parent, "button", text);
  node.type = "button";
  node.className = `button${active ? " primary" : ""}${extraClass ? " " + extraClass : ""}`;
  node.addEventListener("click", run(fn));
  return node;
}

function reset() {
  for (const selector of ["#tabNav", "#tools", "#identity", "#panel", "#error", "#notice"])
    $(selector).replaceChildren();
  panel.removeAttribute("aria-busy");
}

function form(title, fields, submit, fn, options = {}) {
  const box = el(options.parent || panel, "section", "");
  box.className = `card form-card${options.className ? " " + options.className : ""}`;
  if (title) el(box, "h2", title);
  if (options.description) el(box, "p", options.description).className = "help";
  const element = el(box, "form", "");
  element.innerHTML = fields;
  const submitButton = el(element, "button", submit);
  submitButton.type = "submit";
  submitButton.className = "primary";
  element.addEventListener("submit", run(async () => {
    submitButton.disabled = true;
    try {
      await fn(Object.fromEntries(new FormData(element)));
    } finally {
      submitButton.disabled = false;
    }
  }));
  return element;
}

function readDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(Error("Không đọc được tệp đã chọn."));
    reader.readAsDataURL(file);
  });
}

async function validateAttachmentFile(file, allowedExtensions = ["pdf", "doc", "docx", "xls", "xlsx", "png", "jpg", "jpeg"]) {
  if (!file || !file.size) throw Error("Hãy chọn tệp cần tải lên.");
  if (file.size > MAX_UPLOAD_BYTES) throw Error("Tệp tối đa 5 MiB.");
  const extension = file.name.split(".").pop().toLowerCase();
  if (!allowedExtensions.includes(extension)) throw Error("Định dạng tệp này không được hỗ trợ.");
  const signature = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  const startsWith = (...bytes) => bytes.every((byte, index) => signature[index] === byte);
  const validSignature = extension === "pdf"
    ? new TextDecoder().decode(signature.slice(0, 5)) === "%PDF-"
    : extension === "png"
      ? startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
      : ["jpg", "jpeg"].includes(extension)
        ? startsWith(0xff, 0xd8, 0xff)
        : ["docx", "xlsx"].includes(extension)
          ? startsWith(0x50, 0x4b, 0x03, 0x04)
          : startsWith(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1);
  if (!validSignature) throw Error("Nội dung tệp không khớp với định dạng đã chọn.");
}

function setNotice(text) {
  $("#notice").textContent = text;
}

async function shareApp() {
  const shareData = {
    title: "Sổ Liên Lạc",
    text: "Mở liên kết này để sử dụng và cài đặt Sổ Liên Lạc trên thiết bị của bạn.",
    url: window.location.origin,
  };
  if (navigator.share) {
    try {
      await navigator.share(shareData);
      return;
    } catch (error) {
      if (error.name === "AbortError") return;
    }
  }
  try {
    await navigator.clipboard.writeText(shareData.url);
    setNotice("Đã sao chép liên kết. Hãy gửi liên kết cho người muốn cài ứng dụng.");
  } catch {
    if (window.prompt("Sao chép liên kết để gửi cho người muốn cài ứng dụng:", shareData.url) !== null)
      setNotice("Hãy gửi liên kết này để người nhận mở và cài ứng dụng.");
  }
}

function login() {
  reset();
  state = null;
  classId = null;
  recentAccounts = [];
  tab = tabs[0];
  $("#identity").textContent = "Cập nhật mỗi ngày, đồng hành cùng con";
  const layout = el(panel, "div", "");
  layout.className = "login-layout";
  const card = el(layout, "section", "");
  card.className = "card login-card";
  el(card, "p", "CHÀO MỪNG BẠN").className = "brand-kicker";
  el(card, "h2", "Đăng nhập hệ thống");
  el(card, "p", "Theo dõi thông tin học tập và kết nối với giáo viên chủ nhiệm.").className = "muted";
  form(
    "",
    '<label>Số điện thoại đăng nhập<input name="login" autocomplete="username" inputmode="tel" required maxlength="50" placeholder="Nhập số điện thoại hoặc tài khoản"></label>' +
      '<label>Mật khẩu<input name="pass" type="password" autocomplete="current-password" required maxlength="128" placeholder="Nhập mật khẩu"></label>' +
      '<p class="help">Phụ huynh dùng số điện thoại đã được giáo viên đăng ký. Giáo viên dùng tên tài khoản được cấp.</p>',
    "Đăng nhập",
    async (data) => {
      const result = await api("login", data);
      if (result.mustChangePassword) {
        renderPasswordForm(true);
        return;
      }
      tab = tabs[0];
      await refresh();
      setNotice("Đăng nhập thành công.");
    },
    { parent: card, className: "login-form-card" },
  );
  const aside = el(layout, "aside", "");
  aside.className = "login-aside";
  el(aside, "span", "🏫").className = "aside-icon";
  el(aside, "h2", "Cùng nhau chăm sóc hành trình học tập");
  el(aside, "p", "Mọi thông tin quan trọng của lớp học được gửi trực tiếp đến gia đình.").className = "muted";
  const list = el(aside, "ul", "");
  list.className = "feature-list";
  for (const text of [
    "Nhận thông báo và lời nhắc từ giáo viên",
    "Theo dõi điểm số, tài liệu và ngày cập nhật",
    "Xác nhận đã xem để giáo viên yên tâm",
  ]) {
    const item = el(list, "li", "");
    el(item, "b", "✓");
    el(item, "span", text);
  }
  const guide = el(aside, "a", "📲 Hướng dẫn cài đặt");
  guide.href = "/huong-dan-cai-dat";
  guide.className = "button subtle install-guide-link";
  button(aside, "Cài Sổ Liên Lạc", installApp, false, "subtle");
  button(aside, "Chia sẻ để cài đặt", shareApp, false, "subtle");
}

function formattedRefreshTime() {
  return lastRefreshedAt
    ? new Intl.DateTimeFormat("vi-VN", { hour: "2-digit", minute: "2-digit" }).format(lastRefreshedAt)
    : null;
}

function renderRefreshControl(parent, label, completionMessage) {
  const control = el(parent, "div", "");
  control.className = "refresh-control";
  const refreshed = formattedRefreshTime();
  const status = el(control, "span", refreshed ? `Cập nhật lúc ${refreshed}` : "Chưa cập nhật");
  status.className = "refresh-status";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const refreshButton = el(control, "button", "");
  refreshButton.type = "button";
  refreshButton.className = "button subtle refresh-button";
  refreshButton.setAttribute("aria-label", label);
  el(refreshButton, "span", "↻").className = "refresh-icon";
  el(refreshButton, "span", label);
  refreshButton.addEventListener("click", run(async () => {
    refreshButton.classList.add("is-refreshing");
    refreshButton.setAttribute("aria-busy", "true");
    status.textContent = "Đang cập nhật…";
    try {
      await refresh();
      setNotice(`${completionMessage} Cập nhật lúc ${formattedRefreshTime()}.`);
    } finally {
      refreshButton.classList.remove("is-refreshing");
      refreshButton.removeAttribute("aria-busy");
    }
  }));
  return control;
}

function renderTools(data) {
  const tools = $("#tools");
  if (data.teacher && data.classes.length > 1) {
    const select = el(tools, "select", "");
    select.className = "class-picker";
    select.setAttribute("aria-label", "Chọn lớp đang quản lý");
    for (const room of data.classes) {
      const option = el(
        select,
        "option",
        `${room.name}${room.teacher_name ? ` · ${room.teacher_name}` : ""}${room.archived ? " · Lưu trữ" : ""}`,
      );
      option.value = room.id;
    }
    select.value = String(classId ?? data.owner);
    select.addEventListener("change", run(async () => {
      classId = select.value;
      recentAccounts = [];
      await refresh();
      setNotice("Đã chuyển sang lớp được chọn.");
    }));
  }
  if (installPrompt) button(tools, "⇩ Cài ứng dụng", installApp);
  if (tab !== "Học sinh")
    renderRefreshControl(tools, "Làm mới dữ liệu", "Dữ liệu đã được làm mới.");
  button(tools, "Đăng xuất", async () => {
    await api("logout");
    login();
    setNotice("Đã đăng xuất thành công.");
  }, false, "subtle logout-button");
}

function renderWelcome(data) {
  const card = el(panel, "section", "");
  card.className = "welcome-card";
  const copy = el(card, "div", "");
  copy.className = "welcome-copy";
  const greetings = {
    admin: {
      kicker: "KHÔNG GIAN QUẢN TRỊ",
      greeting: `Xin chào, ${data.name || "Quản trị viên"}`,
      description: "Quản lý các lớp và phân quyền tài khoản trong hệ thống.",
    },
    teacher: {
      kicker: "KHÔNG GIAN GIÁO VIÊN",
      greeting: `Xin chào thầy/cô ${data.name || data.room}`,
      description: "Chia sẻ thông tin mới nhất đến phụ huynh và học sinh.",
    },
    committee: {
      kicker: "KẾT NỐI BAN PHỤ HUYNH",
      greeting: `Xin chào, ${data.name || "Ban phụ huynh"}`,
      description: `Cùng phối hợp với gia đình và nhà trường · ${data.room}`,
    },
    family: {
      kicker: "GÓC CỦA GIA ĐÌNH",
      greeting: data.parentName?.trim()
        ? `Xin chào, gia đình ${data.parentName.trim()}`
        : `Xin chào, phụ huynh em ${data.name}`,
      description: `Lớp ${data.room} · Thông tin mới nhất từ giáo viên.`,
    },
  };
  const welcome = greetings[data.role] || greetings.family;
  el(copy, "p", welcome.kicker).className = "brand-kicker";
  el(copy, "h2", welcome.greeting);
  el(
    copy,
    "p",
    welcome.description,
  );
  const stats = el(card, "div", "");
  stats.className = "stat-row";
  const unread = data.posts.filter((post) => !post.read.length).length;
  for (const [value, label] of [
    [
      data.teacher
        ? data.activeStudentCount
        : data.posts.length,
      data.teacher ? "Học sinh" : "Tin đã nhận",
    ],
    [unread, data.teacher ? "Chưa xác nhận" : "Chưa xem"],
  ]) {
    const stat = el(stats, "div", "");
    stat.className = "stat";
    el(stat, "strong", String(value));
    el(stat, "span", label);
  }
}

async function refresh() {
  const data = await api("state");
  if (!data) return;
  lastRefreshedAt = new Date();
  state = data;
  if (data.teacher && !classId) classId = data.owner;
  if (data.archived && ["Học sinh", "Môn học"].includes(tab)) tab = "Thông báo";
  reset();
  $("#identity").textContent = data.role === "family"
    ? `${data.room} · Gia đình ${data.parentName || data.name}`
    : `${data.room} · ${roleNames[data.role] || "Tài khoản"}`;
  renderTools(data);
  const visibleTabs = [];
  if (data.canViewPosts || data.canCreatePosts) visibleTabs.push(...tabs);
  if (data.canViewStudents || data.canManageStudents) visibleTabs.push("Học sinh");
  if (data.canManageSubjects) visibleTabs.push("Môn học");
  if (data.canViewTimetable || data.canManageTimetable) visibleTabs.push("Thời khóa biểu");
  if (["teacher", "family", "committee"].includes(data.role)) visibleTabs.push("Tin nhắn");
  if (["teacher", "family"].includes(data.role)) visibleTabs.push("Đơn xin nghỉ");
  visibleTabs.push("Tài khoản");
  for (const name of visibleTabs) {
    button($("#tabNav"), name, async () => {
      tab = name;
      if (name !== "Học sinh") recentAccounts = [];
      await refresh();
    }, name === tab);
  }
  renderWelcome(data);
  if (data.archived) {
    const notice = el(
      panel,
      "section",
      data.teacher
        ? "Lớp đang lưu trữ. Dữ liệu được giữ nguyên; hãy khôi phục lớp trong mục Tài khoản để tiếp tục quản lý và gửi tin."
        : "Lớp đã được lưu trữ. Bạn vẫn có thể xem lại thông tin đã nhận.",
    );
    notice.className = "archive-notice";
  }
  if (tab === "Tài khoản") return renderAccount(data);
  if (tab === "Học sinh" && (data.canViewStudents || data.canManageStudents))
    return renderStudents(data);
  if (tab === "Môn học" && data.canManageSubjects && !data.archived)
    return renderSubjects(data);
  if (tab === "Thời khóa biểu") return renderTimetable(data);
  if (tab === "Tin nhắn") return renderMessages(data);
  if (tab === "Đơn xin nghỉ") return renderLeaveRequests(data);
  return renderPosts(data);
}

async function renderMessages(data) {
  const card = el(panel, "section", "");
  card.className = "card messaging-card";
  const heading = el(card, "div", "");
  heading.className = "section-heading";
  const title = el(heading, "div", "");
  el(title, "h2", "Tin nhắn riêng");
  el(title, "p", "Trao đổi 1–1 với thành viên thuộc lớp này.").className = "muted";
  const layout = el(card, "div", "");
  layout.className = "messaging-layout";
  const peerList = el(layout, "nav", "");
  peerList.className = "message-peer-list";
  peerList.setAttribute("aria-label", "Danh sách hội thoại");
  const thread = el(layout, "section", "");
  thread.className = "message-thread";
  const peersData = await api("messagesState");
  const peers = peersData.peers.sort((first, second) =>
    Number(second.unread_count > 0) - Number(first.unread_count > 0) ||
    String(second.latest_at || "").localeCompare(String(first.latest_at || "")) ||
    String(first.name).localeCompare(String(second.name), "vi"),
  );
  peerList.replaceChildren();
  if (!peers.some((peer) => peer.id === messagePeerId)) messagePeerId = peers[0]?.id || null;
  for (const peer of peers) {
    const label = peer.parent_name || peer.name;
    const choice = button(peerList, "", async () => {
      messagePeerId = peer.id;
      await drawThread();
    }, peer.id === messagePeerId, "message-peer");
    choice.setAttribute("aria-label", `${label}${peer.unread_count ? `, ${peer.unread_count} tin chưa đọc` : ""}`);
    choice.dataset.peerId = peer.id;
    el(choice, "strong", label);
    el(choice, "span", peer.account_type === "teacher" ? "Giáo viên" : peer.account_type === "committee" ? "Ban phụ huynh" : "Gia đình").className = "message-peer-role";
    if (peer.unread_count) el(choice, "span", String(peer.unread_count)).className = "message-unread-count";
  }

  async function drawThread() {
    thread.replaceChildren();
    const peer = peers.find((entry) => entry.id === messagePeerId);
    if (!peer) {
      const empty = el(thread, "div", "");
      empty.className = "empty-state";
      el(empty, "span", "✉️");
      el(empty, "p", "Chưa có thành viên để bắt đầu hội thoại.");
      return;
    }
    const peerName = peer.parent_name || peer.name;
    const threadHeading = el(thread, "div", "");
    threadHeading.className = "message-thread-heading";
    el(threadHeading, "h3", peerName);
    el(threadHeading, "span", peer.account_type === "teacher" ? "Giáo viên" : peer.account_type === "committee" ? "Ban phụ huynh" : "Gia đình").className = "muted";
    const result = await api("messageThread", { recipientId: peer.id });
    peer.unread_count = 0;
    const peerButton = peerList.querySelector(`[data-peer-id="${peer.id}"]`);
    peerButton?.setAttribute("aria-label", peerName);
    peerButton?.querySelector(".message-unread-count")?.remove();
    const messages = el(thread, "div", "");
    messages.className = "message-list";
    if (!result.messages.length) el(messages, "p", "Chưa có tin nhắn. Hãy bắt đầu cuộc trò chuyện.").className = "muted";
    for (const entry of result.messages) {
      const own = entry.sender_id === data.userId;
      const bubble = el(messages, "article", "");
      bubble.className = `message-bubble${own ? " is-own" : ""}`;
      el(bubble, "strong", own ? "Bạn" : entry.sender_name);
      el(bubble, "p", entry.body);
      el(bubble, "time", new Intl.DateTimeFormat("vi-VN", { dateStyle: "short", timeStyle: "short" }).format(new Date(entry.created_at)));
    }
    if (data.archived) {
      el(thread, "p", "Lớp đang lưu trữ; không thể gửi tin nhắn mới.").className = "help";
      return;
    }
    const composer = form(
      "",
      '<label>Tin nhắn<textarea name="body" rows="3" required maxlength="2000" placeholder="Nhập nội dung trao đổi..."></textarea></label><p class="help">Tối đa 2.000 ký tự.</p>',
      "Gửi tin nhắn",
      async ({ body }) => {
        await api("messageSend", { recipientId: peer.id, body });
        await refresh();
        setNotice("Đã gửi tin nhắn.");
      },
      { parent: thread, className: "message-composer" },
    );
    composer.elements.body.focus();
  }

  await drawThread();
}

async function renderLeaveRequests(data) {
  const card = el(panel, "section", "");
  card.className = "card leave-requests-card";
  const heading = el(card, "div", "");
  heading.className = "section-heading";
  const title = el(heading, "div", "");
  el(title, "h2", "Đơn xin nghỉ");
  el(title, "p", data.role === "teacher" ? "Xem và xử lý đơn của học sinh trong lớp đang chọn." : "Gửi đơn cho giáo viên phụ trách và theo dõi trạng thái.").className = "muted";
  const { requests } = await api("leaveState");
  const statusLabels = { pending: "Chờ xử lý", approved: "Đã duyệt", rejected: "Đã từ chối" };
  if (data.role === "family" && !data.archived) {
    const requestForm = form(
      "Gửi đơn xin nghỉ",
      '<label>Từ ngày<input type="date" name="fromDay" required></label><label>Đến ngày<input type="date" name="toDay" required></label><label>Lý do<textarea name="reason" rows="3" required maxlength="500" placeholder="Nêu ngắn gọn lý do xin nghỉ"></textarea></label><p class="help">Tối đa 500 ký tự. Đơn sẽ được gửi cho giáo viên phụ trách lớp.</p>',
      "Gửi đơn",
      async (fields) => {
        await api("leaveCreate", fields);
        await refresh();
        setNotice("Đã gửi đơn xin nghỉ cho giáo viên.");
      },
      { parent: card, className: "leave-request-form" },
    );
    requestForm.elements.fromDay.value = new Date().toLocaleDateString("sv-SE");
    requestForm.elements.toDay.value = requestForm.elements.fromDay.value;
  }
  if (data.archived && data.role === "family")
    el(card, "p", "Lớp đã lưu trữ; không thể gửi đơn mới.").className = "archive-notice";
  const listHeading = el(card, "h3", data.role === "teacher" ? "Đơn trong lớp" : "Đơn của học sinh");
  listHeading.className = "leave-list-heading";
  const list = el(card, "div", "");
  list.className = "leave-request-list";
  if (!requests.length) {
    const empty = el(list, "div", "");
    empty.className = "empty-state";
    el(empty, "span", "🗓️");
    el(empty, "p", "Chưa có đơn xin nghỉ.");
  }
  for (const request of requests) {
      const row = el(list, "article", "");
      row.className = "leave-request-item";
      const rowHeading = el(row, "div", "");
      rowHeading.className = "leave-request-heading";
      const studentName = data.role === "teacher" ? request.student_name : data.name;
      el(rowHeading, "strong", `${studentName} · ${request.from_day === request.to_day ? request.from_day : `${request.from_day} – ${request.to_day}`}`);
      const status = el(rowHeading, "span", statusLabels[request.status] || request.status);
      status.className = `pill leave-status is-${request.status}`;
      if (data.role === "teacher") el(row, "p", `Người gửi: ${request.requester_name}`).className = "muted";
      el(row, "p", request.reason);
      if (request.reviewed_at && request.reviewer_name) el(row, "p", `Xử lý bởi ${request.reviewer_name}`).className = "muted";
      if (data.role === "teacher" && request.status === "pending") {
        const actions = el(row, "div", "");
        actions.className = "leave-request-actions";
        button(actions, "Duyệt", async () => {
          await api("leaveReview", { id: request.id, status: "approved" });
          await refresh();
          setNotice("Đã duyệt đơn xin nghỉ.");
        }, true);
        button(actions, "Từ chối", async () => {
          if (!confirm(`Từ chối đơn xin nghỉ của ${studentName}?`)) return;
          await api("leaveReview", { id: request.id, status: "rejected" });
          await refresh();
          setNotice("Đã từ chối đơn xin nghỉ.");
        }, false, "subtle");
      }
  }
}

function renderClassManagement(data) {
  const card = el(panel, "section", "");
  card.className = "card class-management";
  el(card, "h2", "Quản lý lớp");
  el(card, "p", "Lưu trữ sẽ giữ nguyên học sinh, bài đăng và lịch sử; phụ huynh vẫn xem được nội dung cũ nhưng không nhận tin mới cho đến khi khôi phục lớp.").className = "muted";
  const list = el(card, "div", "");
  list.className = "class-list";
  for (const room of data.classes) {
    const row = el(list, "div", "");
    row.className = "class-row";
    const label = el(row, "div", "");
    el(label, "strong", room.name);
    if (room.teacher_name) el(label, "span", ` · ${room.teacher_name}`).className = "muted";
    if (room.archived) el(label, "span", "Đã lưu trữ").className = "pill";
    if (data.role === "admin") {
      const teacherSelect = el(row, "select", "");
      teacherSelect.setAttribute("aria-label", `Giáo viên phụ trách ${room.name}`);
      const emptyTeacher = el(teacherSelect, "option", "Chọn giáo viên");
      emptyTeacher.value = "";
      for (const teacher of data.teachers) {
        const option = el(teacherSelect, "option", teacher.name);
        option.value = teacher.id;
      }
      teacherSelect.value = room.teacher_id == null ? "" : String(room.teacher_id);
      button(row, "Lưu phụ trách", async () => {
        if (!teacherSelect.value) return setNotice("Hãy chọn giáo viên phụ trách.");
        await api("assignClassTeacher", { id: room.id, teacherId: teacherSelect.value });
        await refresh();
        setNotice("Đã cập nhật giáo viên phụ trách lớp.");
      }, false, "subtle");
    }
    if (!room.archived) button(row, "Đổi tên", async () => {
      const name = prompt("Tên lớp mới:", room.name)?.trim();
      if (!name || name === room.name) return;
      await api("renameClass", { id: room.id, name });
      await refresh();
      setNotice("Đã cập nhật tên lớp.");
    }, false, "subtle");
    button(row, room.archived ? "Khôi phục lớp" : "Lưu trữ lớp", async () => {
      if (
        !room.archived &&
        !confirm(
          `Lưu trữ ${room.name}? Dữ liệu vẫn được giữ lại; lớp có thể khôi phục sau.`,
        )
      )
        return;
      await api(room.archived ? "restoreClass" : "archiveClass", { id: room.id });
      await refresh();
      setNotice(room.archived ? "Đã khôi phục lớp thành công." : "Đã lưu trữ lớp thành công.");
    }, room.archived);
  }
}

function renderRolePermissions(data) {
  const card = el(panel, "section", "");
  card.className = "card role-permissions";
  el(card, "h2", "Quyền theo loại tài khoản");
  el(card, "p", "Quản trị luôn có toàn quyền. Các thay đổi áp dụng cho mọi tài khoản thuộc loại đã chọn.").className = "help";
  const roleSelect = el(card, "select", "");
  roleSelect.setAttribute("aria-label", "Loại tài khoản cần phân quyền");
  for (const role of ["teacher", "family", "committee"]) {
    const option = el(roleSelect, "option", roleNames[role]);
    option.value = role;
  }
  const defaults = {
    teacher: Object.keys(permissionLabels),
    family: ["timetable.view", "posts.view"],
    committee: ["timetable.view", "posts.view", "posts.create"],
  };
  const permissionAvailable = (role, key) =>
    !(role === "family" && key === "timetable.manage") &&
    !(["family", "committee"].includes(role) && ["class.manage", "contacts.view"].includes(key));
  const controls = el(card, "div", "");
  controls.className = "permission-options";
  const draw = () => {
    controls.replaceChildren();
    const permissions = data.rolePermissions[roleSelect.value] || defaults[roleSelect.value];
    for (const [key, label] of Object.entries(permissionLabels)) {
      if (!permissionAvailable(roleSelect.value, key)) continue;
      const wrapper = el(controls, "label", "");
      const input = el(wrapper, "input", "");
      input.type = "checkbox";
      input.name = "permissions";
      input.value = key;
      input.checked = permissions.includes(key);
      el(wrapper, "span", label);
    }
  };
  roleSelect.addEventListener("change", draw);
  draw();
  button(card, "Lưu quyền loại tài khoản", async () => {
    const permissions = [...controls.querySelectorAll('input[name="permissions"]:checked')].map((input) => input.value);
    await api("saveRolePermissions", { role: roleSelect.value, permissions });
    await refresh();
    setNotice(`Đã lưu quyền cho ${roleNames[roleSelect.value]}.`);
  }, true);
}

function renderAdminAccounts(data) {
  const teachers = form(
    "Tạo tài khoản giáo viên",
    '<label>Tên đăng nhập<input name="login" required maxlength="50" autocomplete="off"></label>' +
      '<label>Tên hiển thị / lớp<input name="name" required maxlength="100"></label>',
    "Tạo giáo viên",
    async (values) => {
      const result = await api("createTeacher", values);
      await refresh();
      setNotice(`Đã tạo giáo viên. Mật khẩu tạm thời (chỉ hiển thị lần này): ${result.initialPassword}. Yêu cầu đổi ngay lần đầu đăng nhập.`);
    },
    { description: "Mật khẩu tạm được tạo riêng cho tài khoản và phải đổi ở lần đăng nhập đầu tiên." },
  );
  teachers.classList.add("admin-account-form");
  const classOptions = data.classes.map((room) => `<option value="${room.id}">${room.name.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char])}</option>`).join("");
  const committee = form(
    "Tạo tài khoản ban phụ huynh",
    '<label>Lớp<select name="classId" required><option value="">Chọn lớp</option>' + classOptions + '</select></label>' +
      '<label>Tên đăng nhập<input name="login" required maxlength="50" autocomplete="off"></label>' +
      '<label>Tên hiển thị<input name="name" required maxlength="100"></label>' +
      '<label>Số điện thoại (không bắt buộc)<input name="phone" type="tel" maxlength="30"></label>' +
      '<label>Email (không bắt buộc)<input name="email" type="email" maxlength="254"></label>',
    "Tạo ban phụ huynh",
    async (values) => {
      const result = await api("createCommittee", { ...values, classId: values.classId });
      await refresh();
      setNotice(`Đã tạo tài khoản ban phụ huynh. Mật khẩu tạm thời (chỉ hiển thị lần này): ${result.initialPassword}. Yêu cầu đổi ngay lần đầu đăng nhập.`);
    },
    { description: "Tài khoản chỉ thuộc lớp đã chọn; quyền ban phụ huynh được cấu hình ở mục quyền theo loại tài khoản." },
  );
  committee.classList.add("admin-account-form");
  if (!data.classes.length) {
    committee.querySelector('button[type="submit"]').disabled = true;
    el(committee, "p", "Hãy tạo lớp trước khi thêm ban phụ huynh.").className = "help";
  }
}

function renderAdminUsers(data) {
  const card = el(panel, "section", "");
  card.className = "card admin-users";
  el(card, "h2", "Quản lý người dùng");
  el(card, "p", "Xem trạng thái tài khoản, buộc đăng xuất khỏi mọi thiết bị, khóa/mở khóa hoặc đặt mật khẩu mới. Đăng xuất từ xa không khóa tài khoản.").className = "help";
  const search = el(card, "input", "");
  search.type = "search";
  search.placeholder = "Tìm theo tên, tên đăng nhập hoặc lớp";
  search.setAttribute("aria-label", "Tìm người dùng");
  const list = el(card, "div", "");
  list.className = "admin-user-list";
  const draw = () => {
    list.replaceChildren();
    const query = search.value.trim().toLocaleLowerCase("vi");
    const users = (data.adminUsers || []).filter((user) =>
      [user.name, user.login, user.owner_name, roleNames[user.account_type]]
        .some((value) => String(value || "").toLocaleLowerCase("vi").includes(query)),
    );
    if (!users.length) {
      el(list, "p", "Không tìm thấy người dùng phù hợp.").className = "help";
      return;
    }
    for (const user of users) {
      const row = el(list, "section", "");
      row.className = "admin-user-row";
      const detail = el(row, "div", "");
      el(detail, "strong", `${user.name || "Chưa có tên"} · ${user.login}`);
      const status = user.account_locked ? "Đã khóa" : "Đang hoạt động";
      const changed = user.must_change_password ? " · cần đổi mật khẩu" : "";
      const owner = user.owner_name ? ` · Lớp ${user.owner_name}` : "";
      el(detail, "p", `${roleNames[user.account_type] || "Tài khoản"}${owner} · ${status}${changed} · ${user.failed_login_attempts}/5 lần sai`).className = "help";
      const actions = el(row, "div", "");
      actions.className = "admin-user-actions";
      button(actions, user.account_locked ? "Mở khóa" : "Khóa tài khoản", async () => {
        await api("adminUserLock", { id: user.id, locked: !user.account_locked });
        await refresh();
        setNotice(user.account_locked ? "Đã mở khóa tài khoản." : "Đã khóa tài khoản và kết thúc các phiên đang đăng nhập.");
      }, false, "subtle");
      button(actions, "Đăng xuất khỏi mọi thiết bị", async () => {
        if (!window.confirm(`Buộc ${user.name || user.login} đăng xuất khỏi tất cả thiết bị đang đăng nhập? Tài khoản không bị khóa.`)) return;
        const result = await api("adminUserKick", { id: user.id });
        await refresh();
        setNotice(result.revoked
          ? `Đã kết thúc ${result.revoked} phiên đăng nhập. Tài khoản vẫn hoạt động.`
          : "Tài khoản không có phiên đăng nhập đang hoạt động.");
      }, false, "subtle");
      button(actions, "Đặt lại mật khẩu", async () => {
        const pass = window.prompt("Nhập mật khẩu mới (ít nhất 6 ký tự):");
        if (pass === null) return;
        const repeat = window.prompt("Nhập lại mật khẩu mới:");
        if (repeat === null) return;
        if (pass !== repeat) throw Error("Mật khẩu nhập lại chưa khớp.");
        await api("adminResetUserPassword", { id: user.id, pass, repeat });
        await refresh();
        setNotice("Đã đặt lại mật khẩu, mở khóa và kết thúc các phiên của tài khoản. Người dùng cần đổi mật khẩu khi đăng nhập.");
      }, false, "subtle");
      list.append(row);
    }
  };
  search.addEventListener("input", draw);
  draw();
}

function renderPasswordForm(required = false) {
  if (required) {
    reset();
    state = null;
    classId = null;
    recentAccounts = [];
    tab = tabs[0];
    $("#identity").textContent = "Đổi mật khẩu để bảo vệ tài khoản";
    el(panel, "h2", "Đổi mật khẩu lần đầu");
    el(panel, "p", "Để bảo vệ tài khoản, bạn cần tạo mật khẩu riêng trước khi sử dụng các chức năng khác.").className = "muted";
    const actions = el(panel, "div", "");
    actions.className = "header-actions";
    button(actions, "Đăng xuất", async () => {
      await api("logout");
      login();
      setNotice("Đã đăng xuất thành công.");
    }, false, "logout-button");
  }
  form(
    "Đổi mật khẩu",
    '<label>Mật khẩu hiện tại<input type="password" name="old" autocomplete="current-password" required maxlength="128"></label>' +
      '<label>Mật khẩu mới<input type="password" name="pass" autocomplete="new-password" required minlength="6" maxlength="128"></label>' +
      '<label>Nhập lại mật khẩu mới<input type="password" name="repeat" autocomplete="new-password" required minlength="6" maxlength="128"></label>',
    "Cập nhật mật khẩu",
    async (values) => {
      if (values.pass !== values.repeat) throw Error("Mật khẩu mới nhập lại chưa khớp.");
      await api("password", values);
      login();
      setNotice("Mật khẩu đã đổi. Vui lòng đăng nhập lại bằng mật khẩu mới.");
    },
    { description: "Mật khẩu mới cần từ 6 ký tự trở lên" },
  );
}

function renderAccountDirectory(data) {
  if (!(["teacher", "committee"].includes(data.role))) return;
  const card = el(panel, "section", "");
  card.className = "card admin-users";
  el(card, "h2", data.role === "teacher" ? "Danh sách học sinh" : "Tài khoản khác học sinh");
  el(
    card,
    "p",
    data.role === "teacher"
      ? "Danh sách học sinh/phụ huynh trong lớp đang chọn."
      : "Danh sách giáo viên và ban phụ huynh được gắn với lớp này.",
  ).className = "help";
  const statusFilter = data.role === "teacher" ? el(card, "select", "") : null;
  if (statusFilter) {
    statusFilter.setAttribute("aria-label", "Lọc trạng thái đăng nhập");
    for (const [value, label] of [
      ["all", "Tất cả trạng thái"],
      ["true", "Đang đăng nhập"],
      ["false", "Chưa đăng nhập"],
    ]) {
      const option = el(statusFilter, "option", label);
      option.value = value;
    }
  }
  const list = el(card, "div", "");
  list.className = "admin-user-list";
  const renderRows = () => {
    list.replaceChildren();
    const accounts = (data.accountDirectory || []).filter((account) =>
      !statusFilter || statusFilter.value === "all" || String(account.is_logged_in) === statusFilter.value,
    );
    if (!accounts.length) {
      el(list, "p", "Chưa có tài khoản phù hợp.").className = "help";
      return;
    }
    for (const account of accounts) {
      const row = el(list, "section", "");
      row.className = "admin-user-row";
      const detail = el(row, "div", "");
      el(detail, "strong", `${account.name || "Chưa có tên"} · ${account.login}`);
      const className = account.class_name ? ` · Lớp ${account.class_name}` : "";
      const loginStatus = statusFilter
        ? ` · ${account.is_logged_in ? "Đang đăng nhập" : "Chưa đăng nhập"}`
        : "";
      el(detail, "p", `${roleNames[account.account_type] || "Tài khoản"}${className}${loginStatus}`).className = "help";
    }
  };
  statusFilter?.addEventListener("change", renderRows);
  renderRows();
}

async function renderAccount(data) {
  renderAccountDirectory(data);
  if (data.canManageClassSettings) {
    if (!data.archived) {
      const roomForm = form(
        "Thông tin lớp",
        '<label>Lớp · Trường · Giáo viên<input name="name" required maxlength="100"></label>',
        "Lưu thông tin lớp",
        (values) => change("room", values),
        { description: "Thông tin này hiển thị với các gia đình trong lớp." },
      );
      roomForm.elements.name.value = data.room;
      const fields = '<label>Tên lớp · Trường<input name="name" required maxlength="100" placeholder="Ví dụ: Lớp 4A · Trường Tiểu học"></label>' +
        (data.role === "admin"
          ? '<label>Giáo viên phụ trách<select name="teacherId" required><option value="">Chọn giáo viên</option></select></label>'
          : "");
      const classForm = form(
        "Thêm lớp",
        fields,
        "Tạo lớp mới",
        async ({ name, teacherId }) => {
          const result = await api("createClass", { name, ...(teacherId ? { teacherId } : {}) });
          classId = result.id;
          tab = "Thông báo";
          await refresh();
          setNotice("Đã tạo lớp mới thành công.");
        },
        { description: "Mỗi lớp có danh sách học sinh và sổ thông báo riêng." },
      );
      if (data.role === "admin") {
        const teacherSelect = classForm.elements.namedItem("teacherId");
        for (const teacher of data.teachers) {
          const option = el(teacherSelect, "option", teacher.name);
          option.value = teacher.id;
        }
        if (!data.teachers.length) classForm.querySelector("button[type=submit]").disabled = true;
      }
    }
    renderClassManagement(data);
  }
  const contactForm = form(
    "Thông tin liên hệ của tôi",
    (data.role === "family"
      ? '<label>Tên học sinh<input name="studentName" required maxlength="100" autocomplete="name"></label>' +
        '<label>Tên phụ huynh hoặc người giám hộ<input name="name" required maxlength="100" autocomplete="name"></label>'
      : '<label>Tên hiển thị<input name="name" required maxlength="100" autocomplete="name"></label>') +
      '<label>Số điện thoại (không bắt buộc)<input name="phone" type="tel" maxlength="30" autocomplete="tel"></label>' +
      '<label>Email (không bắt buộc)<input name="email" type="email" maxlength="254" autocomplete="email"></label>',
    "Lưu thông tin liên hệ",
    async (values) => {
      await api("profile", values);
      await refresh();
      setNotice("Đã cập nhật thông tin liên hệ.");
    },
    { description: data.role === "family"
      ? "Bạn có thể cập nhật tên học sinh, tên phụ huynh/người giám hộ và thông tin liên hệ."
      : "Bạn có thể cập nhật tên hiển thị và thông tin liên hệ. Số điện thoại/email chỉ bạn và quản trị xem được; giáo viên phụ trách lớp xem được khi có quyền phù hợp." },
  );
  contactForm.elements.name.value = data.role === "family" ? data.parentName || "" : data.name || "";
  if (data.role === "family") contactForm.elements.studentName.value = data.name || "";
  contactForm.elements.phone.value = data.phone || "";
  contactForm.elements.email.value = data.email || "";
  if (data.role === "admin") {
    renderRolePermissions(data);
    renderAdminAccounts(data);
    renderAdminUsers(data);
  }
  renderPasswordForm();
  if (!data.teacher) await renderPushSettings(data);
  const install = el(panel, "section", "");
  install.className = "card install-card";
  const copy = el(install, "div", "");
  copy.className = "install-copy";
  el(copy, "h2", "Dùng Sổ Liên Lạc như một ứng dụng");
  el(copy, "p", "Thêm biểu tượng vào màn hình chính để mở nhanh và nhận thông báo từ giáo viên.").className = "muted";
  button(install, "Cài ứng dụng", installApp, true);
  button(install, "Chia sẻ để cài đặt", shareApp);
  const help = el(install, "p", "");
  help.className = "help install-help";
  help.hidden = true;
  help.textContent = "Trên điện thoại, mở menu của trình duyệt rồi chọn ‘Thêm vào màn hình chính’ hoặc ‘Cài đặt ứng dụng’.";
}

async function renderPushSettings(data) {
  const card = el(panel, "section", "");
  card.className = "card install-card";
  const copy = el(card, "div", "");
  copy.className = "install-copy";
  el(copy, "h2", "Thông báo trên thiết bị");
  el(copy, "p", "Nhận thông báo khi giáo viên gửi nội dung mới cho gia đình.").className = "muted";
  if (!data.publicKey || !("serviceWorker" in navigator) || !("PushManager" in window)) {
    el(card, "p", "Thông báo đẩy hiện không được hỗ trợ trên thiết bị hoặc trình duyệt này.").className = "help";
    return;
  }
  try {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    const control = button(card, subscription ? "Tắt thông báo" : "Bật thông báo", () => togglePush(data.publicKey, subscription), !subscription);
    control.setAttribute("aria-label", subscription ? "Tắt thông báo trên thiết bị này" : "Bật thông báo trên thiết bị này");
  } catch {
    el(card, "p", "Không thể kiểm tra cài đặt thông báo trên thiết bị này.").className = "help";
  }
}

function decodeKey(value) {
  const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
  const raw = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

async function togglePush(publicKey, subscription) {
  const registration = await navigator.serviceWorker.register("/sw.js");
  const current = subscription || await registration.pushManager.getSubscription();
  if (current) {
    await api("unsubscribe", { endpoint: current.endpoint });
    await current.unsubscribe();
    setNotice("Đã tắt thông báo trên thiết bị này.");
  } else {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") throw Error("Bạn chưa cấp quyền gửi thông báo cho trình duyệt.");
    const created = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: decodeKey(publicKey),
    });
    try {
      await api("subscribe", { subscription: created.toJSON() });
    } catch (error) {
      await created.unsubscribe();
      throw error;
    }
    setNotice("Đã bật thông báo trên thiết bị này.");
  }
  await refresh();
}

async function installApp() {
  if (installPrompt) {
    await installPrompt.prompt();
    installPrompt = null;
    await refresh();
    return;
  }
  const help = document.querySelector(".install-help");
  if (help) {
    help.hidden = !help.hidden;
    return;
  }
  setNotice("Mở menu trình duyệt và chọn ‘Thêm vào màn hình chính’ để cài ứng dụng.");
}

function renderTimetable(data) {
  const weekdays = ["", "Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy", "Chủ nhật"];
  const today = new Date().getDay() || 7;
  const card = el(panel, "section", "");
  card.className = "card class-management";
  el(card, "h2", "Thời khóa biểu");
  let scheduleForm;
  let scheduleDialog;
  if (data.canManageTimetable && !data.archived) {
    const weekdayOptions = weekdays
      .slice(1)
      .map((name, index) => `<option value="${index + 1}">${name}</option>`)
      .join("");
    scheduleDialog = el(card, "dialog", "");
    scheduleDialog.className = "schedule-dialog";
    scheduleForm = form(
      "Thêm hoặc sửa tiết học",
      `<input type="hidden" name="id"><label>Thứ<select name="weekday" required>${weekdayOptions}</select></label><label>Tiết số<input name="period" type="number" min="1" max="12" required></label><label>Môn học đã đăng ký<select name="subjectId" required><option value="">Chọn môn học</option></select></label><label>Giáo viên phụ trách<select name="responsibleTeacher"><option value="">Chưa phân công</option></select></label><label>Thời gian bắt đầu (không bắt buộc)<input name="startTime" type="time"></label><label>Thời gian kết thúc (không bắt buộc)<input name="endTime" type="time"></label>`,
      "Lưu tiết học",
      ({ id, weekday, period, subjectId, startTime, endTime, responsibleTeacher }) =>
        change("scheduleSave", {
          ...(id ? { id } : {}),
          weekday: Number(weekday),
          period: Number(period),
          subjectId,
          startTime,
          endTime,
          responsibleTeacher,
        }),
      { parent: scheduleDialog, description: "Chỉ chọn môn học đã đăng ký cho lớp. Có thể bỏ trống cả hai thời điểm hoặc nhập đủ cặp thời gian." },
    );
    scheduleForm.classList.add("timetable-form");
    const subjectSelect = scheduleForm.elements.namedItem("subjectId");
    for (const subject of data.subjects) {
      const option = el(subjectSelect, "option", subject.name);
      option.value = subject.id;
    }
    const teacherSelect = scheduleForm.elements.namedItem("responsibleTeacher");
    for (const teacher of data.timetableTeachers || []) {
      const option = el(teacherSelect, "option", teacher.name);
      option.value = teacher.name;
    }
    button(scheduleDialog, "Đóng", () => scheduleDialog.close(), false, "subtle");
    button(card, "Thêm tiết học", () => {
      scheduleForm.reset();
      scheduleForm.elements.namedItem("id").value = "";
      scheduleDialog.showModal();
      scheduleForm.elements.namedItem("weekday").focus();
    }, true);
    const downloadCurrent = button(card, "Tải thời khóa biểu hiện tại (.tsv)", () => {
      const currentSchedule = data.timetable.map((entry) => [
        entry.weekday,
        entry.period,
        entry.subject,
        entry.start_time ? String(entry.start_time).slice(0, 5) : "",
        entry.end_time ? String(entry.end_time).slice(0, 5) : "",
        entry.responsible_teacher || "",
      ]);
      const tsv = [
        ["Thứ", "Tiết", "Môn học", "Giờ bắt đầu", "Giờ kết thúc", "Giáo viên phụ trách"],
        ...currentSchedule,
      ].map((row) => row.map((value) => String(value ?? "").replace(/[\t\r\n]+/g, " ")).join("\t")).join("\r\n") + "\r\n";
      const url = URL.createObjectURL(new Blob(["\uFEFF", tsv], { type: "text/tab-separated-values;charset=utf-8" }));
      const link = el(document.body, "a", "");
      link.href = url;
      link.download = "thoi-khoa-bieu-hien-tai.tsv";
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, false, "subtle");
    downloadCurrent.disabled = !data.timetable.length;
    const importForm = form(
      "Nhập thời khóa biểu đã chỉnh sửa",
      '<label>Chọn tệp TSV<input name="file" type="file" accept=".tsv,text/tab-separated-values,.txt" required></label>',
      "Nhập thời khóa biểu",
      async ({ file }) => {
        if (!(file instanceof File) || !file.size) throw Error("Hãy chọn tệp TSV đã điền.");
        if (!/\.(tsv|txt)$/i.test(file.name)) throw Error("Chỉ hỗ trợ tệp TSV hoặc TXT.");
        if (file.size > MAX_UPLOAD_BYTES) throw Error("Tệp thời khóa biểu tối đa 5 MiB.");
        const text = await file.text();
        if (!text.includes("\t") || text.includes("\0")) throw Error("Nội dung tệp không đúng định dạng TSV.");
        await change("scheduleImport", { text });
      },
      {
        description: "Tải thời khóa biểu hiện tại, chỉnh sửa tệp TSV rồi nhập lại (tối đa 5 MiB). Mỗi dòng là một tiết gồm thứ, tiết số, môn học đã đăng ký, giờ bắt đầu/kết thúc và giáo viên phụ trách; thời gian và giáo viên có thể để trống. Tệp nhập chỉ thêm hoặc cập nhật ô thứ-tiết; xóa dòng khỏi tệp không xóa tiết khỏi lịch. Ban phụ huynh cần được quản trị viên cấp quyền quản lý thời khóa biểu.",
      },
    );
    importForm.classList.add("timetable-import-form");
    if (!data.subjects.length) {
      const submit = scheduleForm.querySelector('button[type="submit"]');
      submit.disabled = true;
      el(scheduleForm, "p", "Hãy thêm môn học ở mục Môn học trước khi lập thời khóa biểu.").className = "help";
      importForm.querySelector('button[type="submit"]').disabled = true;
      el(importForm, "p", "Hãy đăng ký môn học trước khi nhập thời khóa biểu.").className = "help";
    }
  }
  if (!data.timetable.length) {
    const empty = el(card, "div", "Chưa có tiết học trong thời khóa biểu.");
    empty.className = "empty-state";
  }
  const maxPeriod = Math.max(5, ...data.timetable.map((entry) => entry.period));
  const entries = new Map(
    data.timetable.map((entry) => [`${entry.weekday}:${entry.period}`, entry]),
  );
  const scroll = el(card, "div", "");
  scroll.className = "timetable-scroll";
  const table = el(scroll, "table", "");
  table.className = "timetable-grid";
  el(table, "caption", `Thời khóa biểu ${data.room}`);
  const head = el(table, "thead", "");
  const headerRow = el(head, "tr", "");
  const periodHeader = el(headerRow, "th", "Tiết");
  periodHeader.scope = "col";
  for (let weekday = 1; weekday <= 7; weekday++) {
    const isToday = weekday === today;
    const th = el(headerRow, "th", isToday ? `${weekdays[weekday]} · Hôm nay` : weekdays[weekday]);
    th.scope = "col";
    if (isToday) th.classList.add("timetable-today-column");
  }
  const body = el(table, "tbody", "");
  for (let period = 1; period <= maxPeriod; period++) {
    const row = el(body, "tr", "");
    const th = el(row, "th", `Tiết ${period}`);
    th.scope = "row";
    for (let weekday = 1; weekday <= 7; weekday++) {
      const cell = el(row, "td", "");
      if (weekday === today) cell.classList.add("timetable-today-column");
      const entry = entries.get(`${weekday}:${period}`);
      if (!entry) {
        cell.textContent = "—";
        cell.className = "timetable-empty-cell";
        continue;
      }
      cell.className = "timetable-cell";
      el(cell, "strong", entry.subject);
      if (entry.start_time || entry.end_time)
        el(cell, "span", [entry.start_time, entry.end_time].filter(Boolean).join("–")).className = "timetable-time";
      if (entry.responsible_teacher)
        el(cell, "span", `GV: ${entry.responsible_teacher}`).className = "timetable-teacher";
      if (data.canManageTimetable && !data.archived) {
        const actions = el(cell, "div", "");
        actions.className = "timetable-actions";
        button(actions, "Sửa", () => {
          scheduleForm.elements.namedItem("id").value = entry.id;
          scheduleForm.elements.namedItem("weekday").value = entry.weekday;
          scheduleForm.elements.namedItem("period").value = entry.period;
          scheduleForm.elements.namedItem("subjectId").value = entry.subject_id ?? "";
          scheduleForm.elements.namedItem("startTime").value = entry.start_time || "";
          scheduleForm.elements.namedItem("endTime").value = entry.end_time || "";
          scheduleForm.elements.namedItem("responsibleTeacher").value = entry.responsible_teacher || "";
          scheduleDialog.showModal();
          scheduleForm.elements.namedItem("subjectId").focus();
        }, false, "subtle");
        button(actions, "Xóa", async () => {
          if (confirm(`Xóa ${weekdays[entry.weekday]}, tiết ${entry.period} (${entry.subject})?`))
            await change("scheduleDelete", { id: entry.id });
        }, false, "subtle");
      }
    }
  }
  const mobile = el(card, "div", "");
  mobile.className = "timetable-mobile";
  for (let weekday = 1; weekday <= 7; weekday++) {
    const dayEntries = data.timetable.filter((entry) => entry.weekday === weekday);
    const day = el(mobile, "section", "");
    day.className = `timetable-mobile-day${weekday === today ? " is-today" : ""}`;
    el(day, "h3", weekday === today ? `${weekdays[weekday]} · Hôm nay` : weekdays[weekday]);
    if (!dayEntries.length) {
      el(day, "p", "Không có tiết học.").className = "timetable-mobile-empty";
      continue;
    }
    for (const entry of dayEntries) {
      const lesson = el(day, "article", "");
      lesson.className = "timetable-mobile-lesson";
      el(lesson, "span", `Tiết ${entry.period}`).className = "timetable-mobile-period";
      el(lesson, "strong", entry.subject);
      if (entry.start_time || entry.end_time)
        el(lesson, "span", [entry.start_time, entry.end_time].filter(Boolean).join("–")).className = "timetable-time";
      if (entry.responsible_teacher)
        el(lesson, "span", `GV: ${entry.responsible_teacher}`).className = "timetable-teacher";
      if (data.canManageTimetable && !data.archived) {
        const actions = el(lesson, "div", "");
        actions.className = "timetable-actions";
        button(actions, "Sửa", () => {
          scheduleForm.elements.namedItem("id").value = entry.id;
          scheduleForm.elements.namedItem("weekday").value = entry.weekday;
          scheduleForm.elements.namedItem("period").value = entry.period;
          scheduleForm.elements.namedItem("subjectId").value = entry.subject_id ?? "";
          scheduleForm.elements.namedItem("startTime").value = entry.start_time || "";
          scheduleForm.elements.namedItem("endTime").value = entry.end_time || "";
          scheduleForm.elements.namedItem("responsibleTeacher").value = entry.responsible_teacher || "";
          scheduleDialog.showModal();
          scheduleForm.elements.namedItem("subjectId").focus();
        }, false, "subtle");
        button(actions, "Xóa", async () => {
          if (confirm(`Xóa ${weekdays[entry.weekday]}, tiết ${entry.period} (${entry.subject})?`))
            await change("scheduleDelete", { id: entry.id });
        }, false, "subtle");
      }
    }
  }
}

function renderSubjects(data) {
  const card = el(panel, "section", "");
  card.className = "card class-management";
  el(card, "h2", "Môn học của lớp");
  el(card, "p", "Thêm các môn học để gắn vào thông báo điểm gửi cho phụ huynh.").className = "muted";
  form(
    "Thêm môn học",
    '<label>Tên môn học<input name="name" required maxlength="80" autocomplete="off" placeholder="Ví dụ: Toán"></label>',
    "Thêm môn học",
    ({ name }) => change("addSubject", { name: name.trim() }),
    { parent: card },
  );
  const list = el(card, "div", "");
  list.className = "class-list";
  if (!data.subjects.length) {
    const empty = el(list, "div", "Chưa có môn học. Hãy thêm môn trước khi đăng thông báo điểm.");
    empty.className = "empty-state";
    return;
  }
  for (const subject of data.subjects) {
    const row = el(list, "div", "");
    row.className = "class-row";
    const label = el(row, "label", "Tên môn học");
    const input = el(label, "input");
    input.type = "text";
    input.value = subject.name;
    input.maxLength = 80;
    input.required = true;
    input.autocomplete = "off";
    button(row, "Lưu tên", () => change("renameSubject", {
      id: subject.id,
      name: input.value.trim(),
    }), false, "subtle");
  }
}

function renderStudents(data) {
  if (!data.canManageStudents || data.archived) {
    const list = el(panel, "section", "");
    list.className = "card student-list read-only-students";
    el(list, "h2", "Danh sách học sinh");
    for (const student of data.students) {
      const row = el(list, "p", `${student.name} · ${student.login}`);
      if (data.canViewContacts && (student.phone || student.email))
        row.append(document.createTextNode(` · ${[student.phone, student.email].filter(Boolean).join(" · ")}`));
    }
    return;
  }
  form(
    "Thêm học sinh và tài khoản gia đình",
    '<label>Họ tên học sinh<input name="name" required maxlength="100" placeholder="Nguyễn Minh An"></label>' +
      '<label>Số điện thoại phụ huynh<input name="login" required maxlength="20" autocomplete="tel" inputmode="tel" placeholder="0912345678"></label>' +
      '',
    "Thêm học sinh",
    (values) => change("student", values),
    { description: "Số điện thoại phải chưa được dùng trong hệ thống. Mật khẩu tạm được tạo riêng; phụ huynh phải đổi ngay lần đầu đăng nhập. Hãy gửi thông tin đăng nhập qua kênh riêng." },
  );
  const importForm = form(
    "Nhập danh sách học sinh",
    '<label>Dán bảng tên và số điện thoại<textarea name="text" rows="5" placeholder="Họ tên\tSố điện thoại\nNguyễn Minh An\t0912345678"></textarea></label>' +
      '<label>Hoặc chọn bảng tính Excel (.xlsx)<input type="file" name="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"></label>' +
      '<p class="file-note">Tệp tối đa 5 MiB. Bảng cần có cột họ tên và số điện thoại; có thể dán trực tiếp từ Excel. Mỗi tài khoản nhận mật khẩu tạm riêng và phải đổi ngay lần đầu đăng nhập.</p>',
    "Nhập và tạo tài khoản",
    async () => {
      const text = importForm.elements.text.value.trim();
      const file = importForm.elements.file.files[0];
      if (!text && !file) throw Error("Hãy dán danh sách hoặc chọn tệp Excel.");
      const fields = {};
      if (text) fields.text = text;
      if (file) {
        await validateAttachmentFile(file, ["xlsx"]);
        fields.file = (await readDataUrl(file)).split(",")[1];
        fields.filename = file.name;
      }
      const result = await api("import", fields);
      recentAccounts = result.accounts;
      await refresh();
      setNotice(
        `Đã tạo ${result.accounts.length} tài khoản học sinh thành công.${result.skipped ? ` Bỏ qua ${result.skipped} số điện thoại đã tồn tại hoặc lặp trong danh sách.` : ""}`,
      );
    },
    { description: "Mỗi lần nhập tối đa 60 học sinh. Số điện thoại 9 hoặc 10 chữ số được dùng làm tên đăng nhập; số đã có trong hệ thống hoặc lặp trong tệp sẽ được bỏ qua. Mỗi tài khoản nhận mật khẩu tạm riêng." },
  );
  if (recentAccounts.length) renderImportResults(recentAccounts);
  const heading = el(panel, "section", "");
  heading.className = "card toolbar-card";
  const title = el(heading, "div", "");
  title.className = "section-heading";
  const familyStudents = data.students.filter((student) => (student.account_type || "family") === "family");
  const activeCount = familyStudents.filter((student) => !student.hidden).length;
  el(title, "h2", `Danh sách học sinh · ${activeCount} đang hoạt động · ${familyStudents.length - activeCount} đã ẩn`);
  renderRefreshControl(title, "Làm mới danh sách", "Danh sách và trạng thái đăng nhập đã được làm mới.");
  const filters = el(heading, "div", "");
  filters.className = "student-filters";
  const search = el(filters, "input", "");
  search.type = "search";
  search.placeholder = "Tìm theo tên hoặc số điện thoại";
  search.setAttribute("aria-label", "Tìm học sinh");
  const accountType = el(filters, "select", "");
  accountType.setAttribute("aria-label", "Lọc loại tài khoản");
  const allTypes = el(accountType, "option", "Tất cả loại tài khoản");
  allTypes.value = "all";
  const accountTypes = [...new Set(["family", ...data.students.map((student) => student.account_type).filter(Boolean)])];
  const accountTypeLabels = {
    family: "Học sinh/Phụ huynh",
    committee: "Ban phụ huynh",
    teacher: "Giáo viên",
    admin: "Quản trị",
  };
  for (const type of accountTypes) {
    const option = el(accountType, "option", accountTypeLabels[type] || type);
    option.value = type;
  }
  accountType.value = "family";
  const visibility = el(filters, "select", "");
  visibility.setAttribute("aria-label", "Lọc trạng thái học sinh");
  for (const [value, label] of [["active", "Đang hoạt động"], ["hidden", "Đã ẩn"], ["all", "Tất cả trạng thái"]]) {
    const option = el(visibility, "option", label);
    option.value = value;
  }
  visibility.value = "active";
  const loginStatus = el(filters, "select", "");
  loginStatus.setAttribute("aria-label", "Lọc trạng thái đăng nhập");
  for (const [value, label] of [
    ["all", "Tất cả trạng thái đăng nhập"],
    ["true", "Đang đăng nhập"],
    ["false", "Chưa đăng nhập"],
  ]) {
    const option = el(loginStatus, "option", label);
    option.value = value;
  }
  const list = el(panel, "div", "");
  list.className = "student-table-scroll";
  list.setAttribute("role", "region");
  list.setAttribute("aria-label", "Danh sách tài khoản trong lớp");
  const selectedIds = new Set();
  const bulk = el(panel, "section", "");
  bulk.className = "card student-bulk-toolbar";
  panel.insertBefore(bulk, list);
  const bulkHeader = el(bulk, "div", "");
  bulkHeader.className = "student-bulk-header";
  const selectAllLabel = el(bulkHeader, "label", "");
  selectAllLabel.className = "student-select-all";
  const selectAll = el(selectAllLabel, "input", "");
  selectAll.type = "checkbox";
  el(selectAllLabel, "span", "Chọn tất cả trong kết quả hiện tại");
  const selectedCount = el(bulkHeader, "span", "Chưa chọn học sinh nào.");
  selectedCount.className = "muted";
  const bulkActions = el(bulk, "div", "");
  bulkActions.className = "student-bulk-actions";
  const hideSelected = button(bulkActions, "Ẩn đã chọn", async () => {
    const ids = [...selectedIds];
    await change("studentsVisibility", { ids, hidden: true });
  }, false, "subtle");
  const showSelected = button(bulkActions, "Hiện lại đã chọn", async () => {
    const ids = [...selectedIds];
    await change("studentsVisibility", { ids, hidden: false });
  }, false, "subtle");
  const resetSelected = button(bulkActions, "Cấp lại mật khẩu đã chọn", async () => {
    const ids = [...selectedIds];
    if (!ids.length) return;
    if (!confirm(`Cấp mật khẩu chung 123456aA@ cho ${ids.length} tài khoản đã chọn? Tất cả phụ huynh phải đổi mật khẩu ngay lần đăng nhập đầu tiên.`)) return;
    await change("studentsReset", { ids });
  });
  const updateBulkControls = (visibleStudents) => {
    const selected = data.students.filter((student) => (student.account_type || "family") === "family" && selectedIds.has(student.id));
    const activeSelected = selected.filter((student) => !student.hidden).length;
    const hiddenSelected = selected.length - activeSelected;
    selectedCount.textContent = selected.length
      ? `Đã chọn ${selected.length} học sinh (${activeSelected} đang hoạt động, ${hiddenSelected} đã ẩn).`
      : "Chưa chọn học sinh nào.";
    hideSelected.disabled = activeSelected === 0;
    showSelected.disabled = hiddenSelected === 0;
    resetSelected.disabled = selected.length === 0;
    const checkedCount = visibleStudents.filter((student) => selectedIds.has(student.id)).length;
    selectAll.disabled = visibleStudents.length === 0;
    selectAll.checked = visibleStudents.length > 0 && checkedCount === visibleStudents.length;
    selectAll.indeterminate = checkedCount > 0 && checkedCount < visibleStudents.length;
  };
  const getFilteredStudents = () => {
    const query = search.value.trim().toLocaleLowerCase("vi");
    return data.students.filter((student) =>
      (accountType.value === "all" || (student.account_type || "family") === accountType.value) &&
      (visibility.value === "all" || (visibility.value === "hidden") === Boolean(student.hidden)) &&
      (loginStatus.value === "all" || String(student.is_logged_in) === loginStatus.value) &&
      `${student.name} ${student.login} ${student.parent_name || ""}`.toLocaleLowerCase("vi").includes(query),
    );
  };
  selectAll.addEventListener("change", () => {
    for (const student of getFilteredStudents().filter((entry) => (entry.account_type || "family") === "family")) {
      if (selectAll.checked) selectedIds.add(student.id);
      else selectedIds.delete(student.id);
    }
    draw();
  });
  const draw = () => {
    list.replaceChildren();
    const visible = getFilteredStudents();
    const selectable = visible.filter((student) => (student.account_type || "family") === "family");
    updateBulkControls(selectable);
    if (!visible.length) {
      const empty = el(list, "div", "");
      empty.className = "empty-state";
      el(empty, "span", "🔎");
      el(empty, "p", search.value.trim()
        ? "Không tìm thấy tài khoản phù hợp."
        : visibility.value === "hidden"
          ? "Không có tài khoản nào đã ẩn."
          : loginStatus.value !== "all"
            ? loginStatus.value === "true"
              ? "Không có tài khoản đang đăng nhập."
              : "Không có tài khoản chưa đăng nhập."
          : accountType.value === "family"
            ? "Lớp chưa có học sinh nào đang hoạt động."
            : "Không có tài khoản phù hợp với bộ lọc.");
      return;
    }
    const table = el(list, "table", "");
    table.className = "student-table";
    const head = el(table, "thead", "");
    const headerRow = el(head, "tr", "");
    for (const label of ["Chọn", "Học sinh", "Tài khoản", "Loại tài khoản", "Đăng nhập hiện tại", "Thao tác"]) {
      const cell = el(headerRow, "th", label);
      cell.scope = "col";
    }
    const body = el(table, "tbody", "");
    for (const student of visible) {
      const row = el(body, "tr", "");
      if (student.hidden) row.className = "is-hidden";
      const selectCell = el(row, "td", "");
      const type = student.account_type || "family";
      if (type === "family") {
        const checkbox = el(selectCell, "input", "");
        checkbox.type = "checkbox";
        checkbox.checked = selectedIds.has(student.id);
        checkbox.setAttribute("aria-label", `Chọn học sinh ${student.name}`);
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) selectedIds.add(student.id);
          else selectedIds.delete(student.id);
          updateBulkControls(selectable);
        });
      }
      const nameCell = el(row, "td", "");
      nameCell.className = "student-name-cell";
      el(nameCell, "strong", student.name);
      if (student.parent_name) el(nameCell, "span", `Phụ huynh · ${student.parent_name}`);
      if (data.canViewContacts && (student.phone || student.email))
        el(nameCell, "span", [student.phone, student.email].filter(Boolean).join(" · "));
      el(row, "td", student.login);
      const labels = {
        family: "Học sinh/Phụ huynh",
        committee: "Ban phụ huynh",
        teacher: "Giáo viên",
        admin: "Quản trị",
      };
      el(row, "td", labels[type] || type);
      el(row, "td", student.is_logged_in ? "Đang đăng nhập" : "Chưa đăng nhập").className = student.is_logged_in ? "student-active-status" : "student-offline-status";
      const actions = el(row, "td", "");
      actions.className = "student-row-actions";
      if (type === "family") {
        button(actions, "Cấp lại mật khẩu", () => {
          const resetForm = form(
            `Cấp lại mật khẩu · ${student.name}`,
            '<label>Mật khẩu mới<input name="pass" type="password" required minlength="6" maxlength="128" autocomplete="new-password"></label>' +
              '<label>Nhập lại mật khẩu mới<input name="repeat" type="password" required minlength="6" maxlength="128" autocomplete="new-password"></label>',
            "Lưu và kết thúc các phiên cũ",
            (values) => change("reset", { ...values, id: student.id }),
            { description: "Sau khi đăng nhập bằng mật khẩu được cấp, gia đình phải đổi mật khẩu ngay lần đầu." },
          );
          resetForm.elements.pass.focus();
        });
        if (data.role === "teacher" && data.canCreatePosts && !student.hidden) {
          button(actions, "Nhắc học tập nhanh", () => openQuickStudentPost(student, "Nhắc học tập", data), false, "subtle quick-action-button quick-reminder-button");
          const gradeButton = button(
            actions,
            "Thông báo điểm nhanh",
            () => openQuickStudentPost(student, "Điểm", data),
            false,
            "subtle quick-action-button quick-grade-button",
          );
          gradeButton.disabled = !data.permissions["grades.create"] || !data.subjects.length;
          if (gradeButton.disabled)
            gradeButton.title = !data.permissions["grades.create"]
              ? "Tài khoản chưa được cấp quyền thông báo điểm."
              : "Hãy thêm môn học trước khi gửi điểm.";
        }
        button(
          actions,
          student.hidden ? "Hiện lại" : "Ẩn học sinh",
          () => change("studentVisibility", { id: student.id, hidden: !student.hidden }),
          false,
          "subtle",
        );
      }
    }
  };
  search.addEventListener("input", draw);
  accountType.addEventListener("change", draw);
  visibility.addEventListener("change", draw);
  loginStatus.addEventListener("change", draw);
  draw();
}

function openQuickStudentPost(student, kind, data) {
  if (kind === "Điểm" && !data.subjects.length) {
    setNotice("Hãy thêm môn học cho lớp trước khi gửi thông báo điểm.");
    return;
  }
  const dialog = el(panel, "dialog", "");
  dialog.className = "quick-action-dialog";
  dialog.setAttribute("aria-label", `${kind} nhanh cho ${student.name}`);
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  const isGrade = kind === "Điểm";
  const fields = (isGrade
    ? '<label>Môn học<select name="subjectId" required><option value="">Chọn môn học</option></select></label>' +
      '<label>Điểm số<input name="score" type="text" inputmode="decimal" required pattern="(?:10(?:[,.]0{1,2})?|[0-9](?:[,.][0-9]{1,2})?)" placeholder="Ví dụ: 5,6 hoặc 9,5"></label>' +
      '<label>Nội dung nhận xét (không bắt buộc)<textarea name="body" rows="3" maxlength="5000"></textarea></label>'
    : '<label>Nội dung nhắc nhở<textarea name="body" rows="3" required maxlength="5000"></textarea></label>' +
      '<label>Hạn hoàn thành (không bắt buộc)<input type="date" name="dueDay"></label>') +
    '<label>Ngày cập nhật<input type="date" name="day" required></label>';
  const postForm = form(
    `${isGrade ? "Thông báo điểm nhanh" : "Nhắc học tập nhanh"} · ${student.name}`,
    fields,
    isGrade ? "Gửi thông báo điểm" : "Gửi nhắc nhở",
    async (values) => {
      const post = {
        kind,
        target: student.id,
        body: values.body,
        day: values.day,
      };
      if (isGrade) {
        post.subjectId = values.subjectId;
        post.score = values.score;
      } else {
        post.dueDay = values.dueDay || null;
      }
      await change("publish", post, `Đã gửi ${isGrade ? "thông báo điểm" : "nhắc học tập"} cho ${student.name}.`);
    },
    { parent: dialog, className: "quick-action-form", description: "Nội dung chỉ gửi tới tài khoản học sinh/phụ huynh này." },
  );
  if (isGrade)
    for (const subject of data.subjects)
      postForm.elements.subjectId.add(new Option(subject.name, String(subject.id)));
  postForm.elements.day.value = new Date().toLocaleDateString("sv-SE");
  const actions = el(dialog, "div", "");
  actions.className = "dialog-actions";
  const closeButton = el(actions, "button", "Đóng");
  closeButton.type = "button";
  closeButton.className = "button subtle";
  closeButton.addEventListener("click", () => dialog.close());
  dialog.showModal();
  (isGrade ? postForm.elements.subjectId : postForm.elements.body).focus();
}

function renderImportResults(accounts) {
  const card = el(panel, "section", "");
  card.className = "card credentials-card";
  el(card, "h2", "Tài khoản đã tạo");
  el(card, "p", "Hãy lưu hoặc sao chép thông tin này ngay và gửi riêng cho từng gia đình. Người dùng phải đổi mật khẩu khi đăng nhập lần đầu.").className = "help";
  const area = el(card, "textarea", accounts.join("\n"));
  area.readOnly = true;
  area.setAttribute("aria-label", "Danh sách tài khoản và mật khẩu tạm");
  button(card, "Sao chép danh sách", async () => {
    await navigator.clipboard.writeText(area.value);
    setNotice("Đã sao chép danh sách tài khoản.");
  }, true);
}

function renderPosts(data) {
  if (
    data.canCreatePosts &&
    !data.archived &&
    (tab !== "Điểm" || (data.permissions["grades.create"] && data.canViewStudents))
  )
    renderPublishForm(data);
  const toolbar = el(panel, "section", "");
  toolbar.className = "card toolbar-card";
  const heading = el(toolbar, "div", "");
  heading.className = "section-heading";
  el(heading, "div", "");
  const title = el(heading.firstChild, "h2", tab);
  const visible = data.posts.filter((post) => post.kind === tab);
  el(heading.firstChild, "p", `${visible.length} nội dung${visible.length === 1 ? "" : ""}`).className = "muted";
  const search = el(toolbar, "input", "");
  search.type = "search";
  search.placeholder = "Tìm nội dung";
  search.setAttribute("aria-label", "Tìm trong nội dung");
  const list = el(panel, "div", "");
  list.className = "post-list";
  const draw = () => {
    list.replaceChildren();
    const query = search.value.trim().toLocaleLowerCase("vi");
    const filtered = visible.filter((post) => {
      const recipient = data.students.find((student) => student.id === post.target)?.name || "";
      return `${post.body} ${post.filename || ""} ${recipient}`.toLocaleLowerCase("vi").includes(query);
    });
    title.textContent = tab;
    heading.firstChild.querySelector("p").textContent = `${filtered.length} nội dung`;
    if (!filtered.length) {
      const empty = el(list, "div", "");
      empty.className = "empty-state";
      el(empty, "span", query ? "🔎" : "📭");
      el(empty, "p", query ? "Không tìm thấy nội dung phù hợp." : "Chưa có nội dung trong mục này.");
      return;
    }
    for (const post of filtered) renderPostCard(list, post, data);
  };
  search.addEventListener("input", draw);
  draw();
}

function renderPublishForm(data) {
  const recipientField = !data.canViewStudents
    || tab === "Bình chọn"
    ? ""
    : `<label>${tab === "Điểm" ? "Học sinh" : "Gửi đến"}<select name="recipient" required></select></label>`;
  const subjectField = tab === "Điểm"
    ? '<label>Môn học<select name="subjectId" required><option value="">Chọn môn học</option></select></label>'
    : "";
  const scoreField = tab === "Điểm"
    ? '<label>Điểm số<input name="score" type="text" inputmode="decimal" required pattern="(?:10(?:[,.]0{1,2})?|[0-9](?:[,.][0-9]{1,2})?)" placeholder="Ví dụ: 5,6 hoặc 9,5" aria-describedby="score-help"></label><p class="help" id="score-help">Nhập điểm từ 0 đến 10; dùng dấu phẩy hoặc dấu chấm cho phần thập phân.</p>'
    : "";
  const contentField = tab === "Điểm"
    ? '<label>Nội dung nhận xét (không bắt buộc)<textarea name="body" rows="4" maxlength="5000" placeholder="Nhận xét thêm về kết quả..."></textarea></label>'
    : tab === "Bình chọn"
      ? '<label>Câu hỏi / chủ đề<textarea name="body" rows="3" required maxlength="5000" placeholder="Nhập câu hỏi cần lấy ý kiến"></textarea></label><p class="help">Thành viên trong lớp chọn Đồng ý, Từ chối hoặc Ý kiến khác (tối đa 500 ký tự). Mỗi tài khoản có thể cập nhật lựa chọn của mình.</p>'
      : '<label>Nội dung<textarea name="body" rows="4" required maxlength="5000" placeholder="Nhập thông tin chia sẻ ..."></textarea></label>';
  const deadlineField = tab === "Nhắc học tập"
    ? '<label>Hạn hoàn thành (không bắt buộc)<input type="date" name="dueDay"></label><p class="help">Hạn còn 2 ngày trở xuống sẽ được tô nổi bật cho gia đình.</p>'
    : "";
  const attachments = tab === "Bình chọn" ? "" : '<label>Đính kèm ảnh, PDF, Word hoặc Excel · tối đa 5 MiB<input type="file" name="attachment" accept=".pdf,.doc,.docx,.xls,.xlsx,.png,.jpg,.jpeg"></label>' +
      '<p class="file-note">Ảnh bài tập viết tay có thể được nhận dạng để chèn nội dung vào thông báo. Tệp được gửi kèm để phụ huynh tải xuống.</p>';
  const publishForm = form(
    `Tạo ${tab.toLocaleLowerCase("vi")}`,
      recipientField +
      subjectField +
      scoreField +
      '<label>Ngày cập nhật<input aria-label="Ngày" type="date" name="day" required></label>' +
      deadlineField +
      contentField +
      attachments,
    tab === "Bình chọn" ? "Tạo bình chọn" : "Gửi thông báo",
    async ({ recipient, subjectId, score, body, day, dueDay, attachment }) => {
      const fields = {
        kind: tab,
        target: tab === "Bình chọn" || !data.canViewStudents || recipient === "0" ? null : recipient || null,
        body,
        day,
      };
      if (tab === "Nhắc học tập") fields.dueDay = dueDay || null;
      if (tab === "Điểm") fields.subjectId = subjectId;
      if (tab === "Điểm") fields.score = score;
      if (attachment?.size) {
        await validateAttachmentFile(attachment);
        fields.filename = attachment.name;
        fields.file = (await readDataUrl(attachment)).split(",")[1];
      }
      await change("publish", fields);
    },
    {
      description: tab === "Bình chọn"
        ? "Bình chọn áp dụng cho cả lớp; mỗi tài khoản trong lớp có thể gửi hoặc cập nhật một phiếu."
        : data.canViewStudents
        ? "Chỉ phụ huynh/học sinh trong lớp được chọn mới xem được nội dung."
        : "Thông báo sẽ được gửi chung cho gia đình trong lớp.",
    },
  );
  if (data.canViewStudents && tab !== "Bình chọn") {
    if (tab !== "Điểm") publishForm.elements.recipient.add(new Option("Cả lớp", "0"));
    for (const student of data.students.filter((entry) => !entry.hidden))
      publishForm.elements.recipient.add(new Option(student.name, String(student.id)));
  }
  if (tab === "Điểm") {
    for (const subject of data.subjects)
      publishForm.elements.subjectId.add(new Option(subject.name, String(subject.id)));
    if (!data.subjects.length) {
      el(publishForm, "p", "Lớp chưa có môn học. Hãy thêm môn học trước khi đăng thông báo điểm.").className = "help";
      button(publishForm, "Mở màn hình môn học", async () => {
        tab = "Môn học";
        await refresh();
      }, false, "subtle");
    }
  }
  publishForm.elements.day.value = new Date().toLocaleDateString("sv-SE");
  if (tab !== "Bình chọn") {
    const ocrButton = el(publishForm, "button", "✦ Nhận dạng chữ viết tay trong ảnh");
    ocrButton.type = "button";
    ocrButton.className = "button subtle";
    ocrButton.disabled = true;
    const status = el(publishForm, "p", "Chọn tệp PNG hoặc JPG để bật nhận dạng.");
    status.className = "form-status";
    status.setAttribute("role", "status");
    publishForm.elements.attachment.addEventListener("change", () => {
      const file = publishForm.elements.attachment.files[0];
      const image = file && ["image/png", "image/jpeg"].includes(file.type) &&
        /\.(png|jpe?g)$/i.test(file.name) && file.size <= MAX_UPLOAD_BYTES;
      ocrButton.disabled = !image;
      status.textContent = image
        ? "Ảnh đã sẵn sàng. Khi xác nhận nhận dạng, ảnh sẽ được gửi tới OpenAI để xử lý."
        : "Chọn ảnh PNG/JPG hợp lệ, tối đa 5 MiB, để bật nhận dạng.";
    });
    ocrButton.addEventListener("click", run(async () => {
      const file = publishForm.elements.attachment.files[0];
      if (!file || !["image/png", "image/jpeg"].includes(file.type))
        throw Error("Hãy chọn ảnh PNG hoặc JPG trước.");
      await validateAttachmentFile(file, ["png", "jpg", "jpeg"]);
      if (!confirm("Ảnh sẽ được tải lên dịch vụ OpenAI để nhận dạng chữ. Chỉ tiếp tục nếu bạn được phép chia sẻ ảnh này.")) return;
      ocrButton.disabled = true;
      status.textContent = "Đang đọc chữ trong ảnh…";
      try {
        const { text } = await api("recognize", { file: await readDataUrl(file) });
        const body = publishForm.elements.body;
        body.value = `${body.value.trim()}${body.value.trim() ? "\n" : ""}${text}`.slice(0, 5000);
        status.textContent =
          text.length > 5000
            ? "Đã chèn tối đa 5.000 ký tự; hãy kiểm tra lại nội dung."
            : "Đã chèn nội dung nhận dạng. Vui lòng đọc soát trước khi gửi.";
        body.focus();
      } finally {
        ocrButton.disabled = false;
      }
    }));
  }
}

function renderPostCard(parent, post, data) {
  const card = el(parent, "article", "");
  const deadlineStatus = post.kind === "Nhắc học tập" ? reminderDeadlineStatus(post.due_day) : null;
  card.className = `post-card${post.hidden ? " is-hidden" : ""}${post.pinned ? " is-pinned" : ""}${deadlineStatus ? ` is-deadline-${deadlineStatus.state}` : ""}`;
  card.dataset.kind = post.kind;
  const audience = data.students.filter((student) => !post.target || student.id === post.target);
  const recipient = post.target
    ? data.teacher
      ? audience[0]?.name || "Tin riêng"
      : data.name
    : "Cả lớp";
  const metadata = el(card, "div", "");
  metadata.className = "post-meta";
  el(metadata, "span", post.day.split("-").reverse().join("/"));
  if (post.pinned) {
    const pinned = el(metadata, "span", "📌 Đã ghim đầu lớp");
    pinned.className = "pill pinned-pill";
    pinned.title = "Thông báo này đang được ghim ở đầu danh sách của lớp";
  }
  const pill = el(metadata, "span", post.kind);
  pill.className = "pill";
  if (post.due_day) {
    el(metadata, "span", `Hạn: ${post.due_day.split("-").reverse().join("/")}`);
    if (deadlineStatus) {
      const deadlinePill = el(metadata, "span", deadlineStatus.label);
      deadlinePill.className = `pill deadline-pill deadline-pill-${deadlineStatus.state}`;
    }
  }
  if (post.kind === "Điểm") {
    el(metadata, "span", post.subject_name || "Chưa phân môn");
    if (post.score !== null && post.score !== undefined)
      el(metadata, "strong", `Điểm: ${String(post.score).replace(".", ",")}`);
  }
  el(metadata, "span", recipient);
  if (post.author_name) el(metadata, "span", `Từ ${post.author_name}`);
  if (post.hidden) el(metadata, "span", "Đã thu hồi").className = "pill";
  if (post.body) el(card, "p", post.body).className = "post-body";
  if (post.kind === "Bình chọn") renderPollVotePanel(card, post);
  if (post.filename) button(card, `↓ ${post.filename}`, async () => {
    const blob = await api("download", { id: post.id });
    const url = URL.createObjectURL(blob);
    const link = el(document.body, "a", "");
    link.href = url;
    link.download = post.filename;
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }, false, "subtle");
  if (data.canManagePosts) {
    if (data.canManageClass) {
      const detail = el(card, "details", "");
      el(detail, "summary", `${post.read.length}/${audience.length} gia đình đã xem`);
      for (const student of audience)
        el(
          detail,
          "div",
          `${post.read.includes(student.id) ? "✓ Đã xem · " : "Chưa xem · "}${student.name}`,
        ).className = "read-row";
    }
    const actions = el(card, "div", "");
    actions.className = "post-actions";
    if (
      !data.archived && post.target === null &&
      ["Thông báo", "Nhắc học tập"].includes(post.kind)
    )
      button(
        actions,
        post.pinned ? "Bỏ ghim" : "📌 Ghim lên đầu",
        () => change("pin", { id: post.id, pinned: !post.pinned }),
        false,
        "subtle",
      );
    if (post.kind !== "Bình chọn") button(actions, "Sửa nội dung", () => {
      const isGrade = post.kind === "Điểm";
      const editForm = form(
        isGrade ? "Chỉnh sửa điểm" : "Chỉnh sửa nội dung",
        (isGrade
          ? '<label>Điểm số<input name="score" type="text" inputmode="decimal" required pattern="(?:10(?:[,.]0{1,2})?|[0-9](?:[,.][0-9]{1,2})?)" placeholder="Ví dụ: 5,6 hoặc 9,5"></label><label>Nội dung nhận xét (không bắt buộc)<textarea name="body" rows="4" maxlength="5000"></textarea></label>'
          : `<label>Nội dung<textarea name="body" rows="4" required maxlength="5000"></textarea></label>${post.kind === "Nhắc học tập" ? '<label>Hạn hoàn thành (không bắt buộc)<input type="date" name="dueDay"></label>' : ""}`),
        "Lưu thay đổi",
        (values) => change("edit", {
          id: post.id,
          body: values.body,
          ...(isGrade ? { score: values.score } : {}),
          ...(post.kind === "Nhắc học tập" ? { dueDay: values.dueDay || null } : {}),
        }),
      );
      if (isGrade) {
        editForm.elements.score.value = post.score == null ? "" : String(post.score).replace(".", ",");
      }
      editForm.elements.body.value = post.body || "";
      if (post.kind === "Nhắc học tập") editForm.elements.dueDay.value = post.due_day || "";
      editForm.scrollIntoView({ behavior: "smooth", block: "center" });
      (isGrade ? editForm.elements.score : editForm.elements.body).focus();
    });
    button(actions, post.hidden ? "Đăng lại" : "Thu hồi", () => change("hide", { id: post.id }), false, "subtle");
    button(actions, "Xóa vĩnh viễn", async () => {
      if (confirm("Xóa vĩnh viễn nội dung này? Thao tác này không thể hoàn tác.")) await change("delete", { id: post.id });
    }, false, "subtle");
  } else if (!data.teacher && post.read.length) {
    el(card, "p", "✓ Gia đình đã xác nhận đã xem").className = "help";
  } else if (!data.teacher) {
    button(card, "✓ Xác nhận đã xem", () => change("read", { id: post.id }), true);
  }
}

function renderPollVotePanel(parent, post) {
  const panel = el(parent, "section", "");
  panel.className = "poll-vote-panel";
  el(panel, "h3", "Kết quả bình chọn");
  const labels = { agree: "Đồng ý", decline: "Từ chối", other: "Ý kiến khác" };
  const counts = post.vote_counts || { agree: 0, decline: 0, other: 0 };
  const total = Object.values(counts).reduce((sum, value) => sum + Number(value || 0), 0);
  const results = el(panel, "div", "");
  results.className = "poll-results";
  for (const choice of ["agree", "decline", "other"]) {
    const count = Number(counts[choice] || 0);
    const percent = total ? Math.round((count / total) * 100) : 0;
    const row = el(results, "div", "");
    row.className = `poll-result poll-result-${choice}`;
    const heading = el(row, "div", "");
    heading.className = "poll-result-heading";
    el(heading, "span", labels[choice]);
    el(heading, "strong", `${count} · ${percent}%`);
    const track = el(row, "div", "");
    track.className = "poll-result-track";
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-label", `${labels[choice]}: ${count} phiếu`);
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", "100");
    track.setAttribute("aria-valuenow", String(percent));
    const bar = el(track, "span", "");
    bar.style.width = `${percent}%`;
  }
  el(panel, "p", `${total} phiếu${total === 1 ? "" : ""}`).className = "poll-total";
  if (Array.isArray(post.vote_responses) && post.vote_responses.length) {
    const details = el(panel, "details", "");
    details.className = "poll-response-details";
    el(details, "summary", `Xem ${post.vote_responses.length} lựa chọn và ý kiến`);
    for (const response of post.vote_responses) {
      const item = el(details, "article", "");
      item.className = "poll-response";
      el(item, "strong", `${response.name} · ${labels[response.choice] || "Lựa chọn"}`);
      if (response.choice === "other") el(item, "p", response.opinion).className = "poll-opinion";
    }
  }
  if (!post.voting_open) {
    el(panel, "p", "Bình chọn đã đóng.").className = "help";
    return;
  }
  const voteForm = el(panel, "form", "");
  voteForm.className = "poll-vote-form";
  const fieldset = el(voteForm, "fieldset", "");
  el(fieldset, "legend", "Lựa chọn của bạn");
  for (const [choice, label] of Object.entries(labels)) {
    const option = el(fieldset, "label", "");
    option.className = "poll-choice-option";
    const radio = el(option, "input", "");
    radio.type = "radio";
    radio.name = `vote-${post.id}`;
    radio.value = choice;
    radio.checked = post.my_vote === choice;
    el(option, "span", label);
  }
  const opinionLabel = el(voteForm, "label", "Ý kiến khác (tối đa 500 ký tự)");
  opinionLabel.className = "poll-opinion-field";
  const opinion = el(opinionLabel, "textarea", "");
  opinion.name = "opinion";
  opinion.rows = 3;
  opinion.maxLength = 500;
  opinion.value = post.my_opinion || "";
  opinion.placeholder = "Nhập ý kiến của bạn";
  const syncOpinionField = () => {
    const otherSelected = voteForm.querySelector(`input[name="vote-${post.id}"]:checked`)?.value === "other";
    opinionLabel.hidden = !otherSelected;
    opinion.required = otherSelected;
  };
  voteForm.addEventListener("change", syncOpinionField);
  syncOpinionField();
  const submit = el(voteForm, "button", post.my_vote ? "Cập nhật lựa chọn" : "Gửi lựa chọn");
  submit.type = "submit";
  submit.className = "button primary";
  voteForm.addEventListener("submit", run(async (event) => {
    event.preventDefault();
    const choice = voteForm.querySelector(`input[name="vote-${post.id}"]:checked`)?.value;
    if (!choice) throw Error("Hãy chọn một phương án.");
    await change("vote", { id: post.id, choice, opinion: opinion.value }, "Đã lưu bình chọn của bạn.");
  }));
}

function reminderDeadlineStatus(dueDay) {
  if (typeof dueDay !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dueDay)) return null;
  const [year, month, day] = dueDay.split("-").map(Number);
  const deadline = Date.UTC(year, month - 1, day);
  const now = new Date();
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const daysLeft = Math.round((deadline - today) / 86400000);
  if (daysLeft < 0) return { state: "overdue", label: "Đã quá hạn" };
  if (daysLeft <= 2)
    return { state: "soon", label: daysLeft === 0 ? "Hạn hôm nay" : `Còn ${daysLeft} ngày` };
  return null;
}

async function change(action, data, successMessage = null) {
  const result = await api(action, data);
  if (action === "studentsReset")
    recentAccounts = result.accounts.map(({ login, password }) => `${login} · ${password}`);
  await refresh();
  if (successMessage) {
    setNotice(successMessage);
  } else if (action === "student") {
    setNotice(`Đã thêm học sinh. Mật khẩu tạm thời (chỉ hiển thị lần này): ${result.initialPassword}. Phụ huynh phải đổi ngay lần đầu đăng nhập.`);
  } else if (action === "studentsVisibility") {
    setNotice(`Đã ${data.hidden ? "ẩn" : "hiện lại"} ${data.ids.length} học sinh thành công.`);
  } else if (action === "studentsReset") {
    setNotice(`Đã cấp mật khẩu tạm chung 123456aA@ cho ${result.accounts.length} tài khoản. Mỗi phụ huynh phải đổi mật khẩu ngay lần đăng nhập đầu tiên.`);
  } else if (action === "scheduleImport") {
    setNotice(`Đã nhập thời khóa biểu: thêm ${result.inserted} tiết, cập nhật ${result.updated} tiết.`);
  } else {
    setNotice("Thao tác đã hoàn tất thành công.");
  }
}

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  installPrompt = event;
  if (state) refresh();
});
run(refresh, false)();
