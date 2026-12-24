const path = require('path');
const fs = require('fs');
const { launchTikTok, isTikTokLoggedIn } = require('./tiktok_browser');
const { shortProductName } = require('./product_link');
require('dotenv').config();

const TIKTOK_UPLOAD_URL = process.env.TIKTOK_UPLOAD_URL || 'https://www.tiktok.com/tiktokstudio/upload?from=creator_center';
// Mặc định: tự bấm Đăng khi đủ thông tin (gắn được sản phẩm nếu có yêu cầu).
// TIKTOK_AUTO_POST=false -> mặc định điền sẵn rồi để bạn tự kiểm tra và bấm Đăng.
// Khi chọn duyệt tay trên Telegram, bot tự mở cửa sổ Chrome kể cả khi TIKTOK_HEADLESS=true.
const AUTO_POST = process.env.TIKTOK_AUTO_POST !== 'false';
// Mặc định chạy Chrome ẩn (không mở cửa sổ), xem tiến trình qua log. TIKTOK_HEADLESS=false để mở cửa sổ xem trực tiếp.
const HEADLESS = process.env.TIKTOK_HEADLESS !== 'false';
const PROCESS_TIMEOUT_MS = (Number(process.env.TIKTOK_PROCESS_TIMEOUT_MIN) || 10) * 60000;
const REVIEW_TIMEOUT_MS = 30 * 60000;

const TXT = {
  editCover: /^(Edit cover|Chỉnh sửa ảnh bìa|Sửa ảnh bìa|Chọn ảnh bìa|Select cover)$/i,
  uploadCoverTab: /^(Upload cover|Tải lên ảnh bìa|Tải ảnh bìa lên|Tải lên)$/i,
  confirm: /^(Confirm|Xác nhận|Done|Xong|Save|Lưu)$/i,
  post: /^(Post|Đăng|Schedule|Lên lịch|Hẹn giờ|Đặt lịch)$/i,
  postNow: /^(Post now|Đăng ngay)$/i,
  // Nút xác nhận trong hộp thoại hiện ra sau khi bấm Đăng/Lên lịch (vd "Tiếp tục đăng?", "Lên lịch bài đăng?")
  confirmSubmit: /^(Post now|Đăng ngay|Continue|Tiếp tục|Schedule|Lên lịch|Hẹn giờ|Xác nhận|Confirm|Đồng ý)$/i,
  dismiss: /^(Got it|Đã hiểu|Not now|Để sau|Bỏ qua|Skip|OK)$/i,
  // Hộp thoại "Hủy bỏ bài đăng này?" (bấm nhầm nút Hủy bỏ) -> phải bấm "Tiếp tục chỉnh sửa" để giữ bài
  discardDialog: /(Hủy bỏ bài đăng này|Discard (this )?post)/i,
  keepEditing: /^(Tiếp tục chỉnh sửa|Continue editing|Keep editing)$/i,
  addLinkSection: /^(Thêm liên kết|Add link)$/i,
  addLinkBtn: /^(\+\s*)?(Thêm|Add)$/i,
  productType: /^(Sản phẩm|Products?)$/i,
  productModal: /(Thêm liên kết sản phẩm|Add product link)/i,
  productTabs: [/^Cửa hàng của tôi$|^My shop$/i, /^Trưng bày sản phẩm$|^Showcase$/i],
  next: /^(Tiếp|Tiếp theo|Next)$/i,
  linkTypeLabel: /(Loại liên kết|Link type)/i,
  addProduct: /^(Thêm|Add)$/i,
  posted: /(Your video (has been|is being) (uploaded|posted|scheduled)|Video (của bạn )?(đã|đang) được (đăng|tải lên|lên lịch)|Manage (your )?posts|Quản lý bài đăng|Upload another video|Tải lên video khác|View post|Xem bài đăng)/i
};

async function shot(page, dir, name) {
  const p = path.join(dir, `tiktok_${name}_${Date.now()}.png`);
  await page.screenshot({ path: p }).catch(() => {});
  return p;
}

// Tắt các popup hướng dẫn / thông báo của TikTok Studio nếu có
async function dismissPopups(page) {
  await page.evaluate(() => {
    document.getElementById('react-joyride-portal')?.remove();
    document.querySelectorAll('.react-joyride__overlay, .react-joyride__portal, [data-test-id="overlay"]').forEach((el) => el.remove());
  }).catch(() => {});
  const btns = page.getByRole('button', { name: TXT.dismiss });
  const n = await btns.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    const b = btns.nth(i);
    if (await b.isVisible().catch(() => false)) await b.click().catch(() => {});
  }
}

// Nút Đăng ở cuối form. Khi chuyển sang "Lên lịch", TikTok đổi nút này (chữ "Đăng" -> "Lên lịch",
// có bản render lại nút mới / đổi data-e2e) và mục "Lên lịch" ở phần Thời điểm đăng cũng trùng chữ.
// Locator cũ `.or(...).first()` lấy phần tử ĐẦU TIÊN theo DOM, kể cả phần tử ẩn hoặc nằm trong
// khung hẹn giờ -> bấm nhầm / chờ nút ẩn tới timeout. Vì vậy mỗi lần cần bấm đều dò lại:
// chỉ nút đang hiện, không nằm trong khung hẹn giờ / hộp thoại, ưu tiên nút có data-e2e post/schedule,
// lấy nút CUỐI CÙNG trong DOM (thanh nút ở cuối form).
// data-e2e phải KHỚP TRỌN (post_button / post_video_button / schedule_button): nút Hủy bỏ có
// data-e2e="discard_post_button" chứa "post_button", trước đây khớp một phần nên bị bấm nhầm.
async function locateSubmitButton(page) {
  const found = await page.evaluate((src) => {
    const re = new RegExp(src, 'i');
    document.querySelectorAll('[data-bot-submit]').forEach((el) => el.removeAttribute('data-bot-submit'));
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
    };
    const label = (el) => (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');
    const list = [...document.querySelectorAll('button, [role="button"]')].filter((el) => {
      if (!visible(el)) return false;
      if (el.closest('[data-e2e="schedule_container"], [role="dialog"], [aria-modal="true"]')) return false;
      const e2e = el.getAttribute('data-e2e') || '';
      if (/discard|cancel|draft/i.test(e2e)) return false;
      return /^(post|schedule)_(video_)?button$/i.test(e2e) || re.test(label(el));
    });
    const byE2e = list.filter((el) => /^(post|schedule)_(video_)?button$/i.test(el.getAttribute('data-e2e') || ''));
    const el = (byE2e.length ? byE2e : list).pop();
    if (!el) return null;
    el.setAttribute('data-bot-submit', '1');
    return { text: label(el), e2e: el.getAttribute('data-e2e') || '' };
  }, TXT.post.source).catch(() => null);
  return found ? { ...found, btn: page.locator('[data-bot-submit="1"]').first() } : null;
}

// Liệt kê các nút đang hiện ở cuối form để chẩn đoán khi không bấm được nút Đăng/Lên lịch
async function describeSubmitArea(page) {
  return page.evaluate(() => [...document.querySelectorAll('button, [role="button"]')]
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
    .slice(-8)
    .map((el) => `"${(el.innerText || '').trim().slice(0, 20)}" e2e=${el.getAttribute('data-e2e') || '-'} disabled=${el.disabled || el.getAttribute('aria-disabled') === 'true'}`)
    .join(' | ')).catch(() => '');
}

// Đợi nút Đăng/Lên lịch bật rồi bấm. Bị phần tử khác che (lịch / ô chọn giờ chưa đóng) thì bấm bằng DOM.
async function clickSubmit(page, screenshotsDir, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await dismissPopups(page);
    const s = await locateSubmitButton(page);
    if (s && await isEnabled(s.btn)) {
      await s.btn.scrollIntoViewIfNeeded().catch(() => {});
      try {
        await s.btn.click({ timeout: 5000 });
      } catch (e) {
        console.error(`   (bấm "${s.text}" bị chặn: ${e.message.split('\n')[0]}) -> bấm bằng DOM`);
        const ok = await s.btn.evaluate((el) => { el.click(); return true; }).catch(() => false);
        if (!ok) { await page.waitForTimeout(1000); continue; }
      }
      console.error(`🖱️ Đã bấm nút "${s.text}"${s.e2e ? ` (data-e2e=${s.e2e})` : ''}`);
      return s;
    }
    await page.waitForTimeout(1000);
  }
  await shot(page, screenshotsDir, 'submit_not_clickable');
  throw new Error(`Không bấm được nút Đăng/Lên lịch sau ${timeoutMs / 1000}s. Các nút đang hiện: ${await describeSubmitArea(page)}`);
}

async function isEnabled(btn) {
  if (!(await btn.isVisible().catch(() => false))) return false;
  if (!(await btn.isEnabled().catch(() => false))) return false;
  const attrs = await btn.evaluate((el) => [el.getAttribute('aria-disabled'), el.getAttribute('data-disabled')]).catch(() => []);
  return !attrs.includes('true');
}

// Ô caption là editor contenteditable (DraftJS). TikTok tự điền tên file vào -> xóa rồi điền caption & hashtag.
async function fillCaption(page, caption) {
  const editor = page.locator('.public-DraftEditor-content, [contenteditable="true"]').first();
  await editor.waitFor({ state: 'visible', timeout: 60000 });
  await editor.scrollIntoViewIfNeeded().catch(() => {});
  await editor.click();
  await page.waitForTimeout(500);

  // Đảm bảo cấp quyền clipboard để dán nội dung (DraftJS trên TikTok xử lý chuẩn nhất qua paste)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://www.tiktok.com' }).catch(() => {});

  // 1. Xóa toàn bộ nội dung cũ (TikTok tự điền tên file video)
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Backspace');
  await page.waitForTimeout(300);

  // 2. Phương án chính: Dán qua clipboard
  let filledSuccess = false;
  try {
    await page.evaluate((text) => navigator.clipboard.writeText(text), caption);
    await page.keyboard.press('Control+V');
    await page.waitForTimeout(1200);

    const currentText = await editor.innerText().catch(() => '');
    if (currentText && currentText.trim().length >= Math.min(caption.trim().length * 0.5, 30)) {
      filledSuccess = true;
      console.error(`📝 Đã điền caption & hashtag qua Clipboard (${currentText.trim().length} ký tự)`);
    }
  } catch (e) {
    console.error('⚠️ Dán qua clipboard không thành công:', e.message);
  }

  // 3. Phương án dự phòng nếu clipboard không ăn: gõ từng dòng bằng insertText
  if (!filledSuccess) {
    console.error('⚠️ Thử phương án dự phòng gõ văn bản từng dòng...');
    await editor.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Backspace');
    await page.waitForTimeout(300);

    const lines = caption.replace(/\r/g, '').split('\n');
    for (const [i, line] of lines.entries()) {
      const trimmed = line.trim();
      if (trimmed) {
        await page.keyboard.insertText(trimmed);
        await page.waitForTimeout(200);
      }
      if (i < lines.length - 1) {
        await page.keyboard.press('Shift+Enter');
        await page.waitForTimeout(200);
      }
    }
  }

  // Nếu kết thúc bằng hashtag thì TikTok mở gợi ý hashtag -> bấm phím Space + Escape để đóng gợi ý
  await page.keyboard.press('Escape').catch(() => {});
  if (/#\S+$/.test(caption.trim())) {
    await page.keyboard.insertText(' ').catch(() => {});
    await page.waitForTimeout(300);
    await page.keyboard.press('Escape').catch(() => {});
  }
  await page.waitForTimeout(800);
}

// Gắn link sản phẩm TikTok Shop:
// "Thêm liên kết" -> (chọn loại Sản phẩm -> Tiếp) -> hộp "Thêm liên kết sản phẩm"
// -> thử lần lượt tab "Cửa hàng của tôi" / "Trưng bày sản phẩm": tìm theo ID -> tick dòng có ID
// -> Tiếp -> (sửa tên hiển thị, tối đa 30 ký tự) -> Thêm
async function addProductLink(page, product, screenshotsDir) {
  await dismissPopups(page);

  // Chỉ xét phần tử đang hiển thị: hộp "Thêm liên kết" (ẩn) cũng có tiêu đề + nút giống vậy
  const section = page.getByText(TXT.addLinkSection).filter({ visible: true }).first();
  await section.waitFor({ state: 'visible', timeout: 20000 });
  await section.scrollIntoViewIfNeeded();

  // Nút "+ Thêm" = nút đầu tiên nằm ngay sau nhãn "Thêm liên kết" trên form upload
  const openBtn = section.locator('xpath=following::button[1]');
  const btnHtml = await openBtn.evaluate((el) => el.outerHTML.slice(0, 200)).catch(() => '(không thấy nút)');
  console.error(`🔘 Nút mở "Thêm liên kết": ${btnHtml}`);

  // Hộp 1 "Thêm liên kết": Loại liên kết = [Sản phẩm ▾] -> Tiếp.
  // Quan trọng: dùng [role="dialog"] để bắt đúng toàn bộ hộp thoại (không bị bắt nhầm vào common-modal-header)
  const modal = page.locator('[role="dialog"]').filter({ has: page.getByText(TXT.productModal) }).last();
  const typeModal = page.locator('[role="dialog"]').filter({ has: page.getByText(TXT.linkTypeLabel) }).last();
  // Bất kỳ hộp thoại nào đang hiện (kể cả khi tiêu đề khác dự kiến)
  const anyDialog = page.locator('[role="dialog"], [aria-modal="true"], [class*="Modal" i][class*="content" i]')
    .filter({ visible: true }).last();
  const dialogOpen = async () => (await modal.isVisible().catch(() => false))
    || (await typeModal.isVisible().catch(() => false))
    || (await anyDialog.isVisible().catch(() => false));

  // Gợi ý hashtag/@ của ô caption có thể còn mở -> đóng 1 lần trước khi bấm (KHÔNG bấm Escape sau khi đã bấm nút,
  // vì Escape sẽ đóng luôn hộp thoại vừa mở)
  await page.keyboard.press('Escape').catch(() => {});
  await page.getByText(/^(Chi tiết|Details)$/i).filter({ visible: true }).first().click({ timeout: 2000 }).catch(() => {});
  await page.waitForTimeout(800);

  const clickWays = [
    ['click thường', () => openBtn.click({ timeout: 5000 })],
    ['click chuột theo tọa độ', async () => {
      await openBtn.scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);
      const box = await openBtn.boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    }],
    ['click DOM', () => openBtn.evaluate((el) => el.click())],
    ['click force', () => openBtn.click({ force: true, timeout: 5000 })]
  ];
  for (const [way, doClick] of clickWays) {
    if (await dialogOpen()) break;
    await doClick().catch((e) => console.error(`   (lỗi khi ${way}: ${e.message.split('\n')[0]})`));
    console.error(`🖱️ Bấm "+ Thêm" (${way})`);
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && !(await dialogOpen())) await page.waitForTimeout(300);
  }
  if (!(await dialogOpen())) {
    await shot(page, screenshotsDir, 'add_link_not_open');
    throw new Error('Bấm "+ Thêm" ở mục "Thêm liên kết" nhưng hộp thoại không mở');
  }
  if (!(await modal.isVisible().catch(() => false)) && !(await typeModal.isVisible().catch(() => false))) {
    const txt = await anyDialog.innerText().catch(() => '');
    console.error(`ℹ️ Hộp thoại đã mở nhưng tiêu đề lạ: "${txt.slice(0, 150).replace(/\n/g, ' | ')}"`);
    await shot(page, screenshotsDir, 'add_link_dialog');
  }
  if (await typeModal.isVisible().catch(() => false)) {
    console.error('🔗 Hộp "Thêm liên kết": chọn loại Sản phẩm -> Tiếp');
    // Ô dropdown đang hiển thị "Sản phẩm" (có thể kèm icon / mũi tên) -> đã đúng loại
    if (!(await typeModal.getByText(/(Sản phẩm|Products?)/i).first().isVisible().catch(() => false))) {
      // Đang chọn loại khác -> mở dropdown, chọn "Sản phẩm"
      await typeModal.locator('[role="combobox"], [class*="select" i], [class*="dropdown" i]').first().click().catch(() => {});
      await page.waitForTimeout(800);
      await page.getByRole('option', { name: TXT.productType }).or(page.getByText(TXT.productType)).last().click();
      await page.waitForTimeout(800);
    }
    await typeModal.getByRole('button', { name: TXT.next }).last().click();
  }
  await modal.waitFor({ state: 'visible', timeout: 20000 });
  console.error('🔗 Đã mở hộp "Thêm liên kết sản phẩm"');

  const productTabs = [
    { name: 'Trưng bày sản phẩm', re: /Trưng bày sản phẩm|Showcase/i },
    { name: 'Cửa hàng của tôi', re: /Cửa hàng của tôi|My shop/i }
  ];

  let selected = false;
  let unavailable = false;
  for (const tabInfo of productTabs) {
    console.error(`🔍 Đang kiểm tra tab: "${tabInfo.name}"...`);
    // Tìm phần tử NHỎ NHẤT có text đúng bằng tên tab (không lấy div cha bọc cả thanh tab),
    // lấy tọa độ thật rồi bấm chuột vào đó; sau đó kiểm tra tab đã active chưa.
    const findTab = () => page.evaluate((pattern) => {
      const re = new RegExp(pattern.normalize('NFC'), 'i');
      const visible = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      // Tìm trong các hộp thoại đang hiện (hộp thoại có thể render qua portal, không nằm trong `modal`)
      const roots = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')].filter(visible);
      const nodes = (roots.length ? roots : [document.body])
        .flatMap((root) => [...root.querySelectorAll('*')])
        .filter((n) => visible(n) && re.test((n.textContent || '').normalize('NFC')));
      // Bỏ các phần tử có con cũng khớp -> còn lại phần tử sâu nhất (chính là chữ trên tab)
      const leaf = nodes.find((n) => !nodes.some((m) => m !== n && n.contains(m)));
      if (!leaf) return null;
      const tabEl = leaf.closest('[role="tab"], .TUXTabBar-item, [class*="TabBar-item" i], [class*="tab-item" i]') || leaf;
      const r = leaf.getBoundingClientRect();
      const active = tabEl.getAttribute('aria-selected') === 'true'
        || /active|selected/i.test(`${tabEl.className} ${leaf.className}`);
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, active, html: tabEl.outerHTML.slice(0, 150) };
    }, tabInfo.re.source).catch(() => null);

    let tabPos = null;
    for (let i = 0; i < 10 && !tabPos; i++) {
      tabPos = await findTab();
      if (!tabPos) await page.waitForTimeout(500);
    }
    if (!tabPos) {
      console.error(`⚠️ Không thấy tab: ${tabInfo.name}`);
      continue;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      await page.mouse.click(tabPos.x, tabPos.y);
      await page.waitForTimeout(1500);
      tabPos = (await findTab()) || tabPos;
      if (tabPos.active) break;
    }
    console.error(`👉 Đã bấm chuyển sang tab: ${tabInfo.name}${tabPos.active ? '' : ' (chưa xác nhận active)'} — ${tabPos.html}`);
    await shot(page, screenshotsDir, `tab_${tabInfo.name.replace(/\s+/g, '_')}`);

    const search = modal.locator('input[placeholder*="Tìm kiếm" i], input[placeholder*="Search" i], input[type="text"]').first();
    await search.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
    if (await search.isVisible().catch(() => false)) {
      await search.click();
      await search.fill('');
      await search.fill(product.id);
      await search.press('Enter');
      console.error(`🔎 Đã gõ tìm ID: ${product.id}`);
      await page.waitForTimeout(3000);
    } else {
      console.error(`⚠️ Không tìm thấy ô nhập tìm kiếm sản phẩm trong tab ${tabInfo.name}`);
      continue;
    }

    // Dòng có đúng ID sản phẩm (ô ID hiển thị đầy đủ dãy số)
    const idCell = modal.getByText(product.id).first();
    if (!(await idCell.isVisible().catch(() => false))) {
      console.error(`❌ Không thấy ID ${product.id} trong tab ${tabInfo.name}`);
      continue;
    }
    console.error(`🎯 Đã tìm thấy sản phẩm ${product.id} trong tab ${tabInfo.name}!`);

    const row = modal.locator('tr, [role="row"], [class*="row" i], [class*="item" i]')
      .filter({ has: idCell })
      .last();
    const rowText = await row.innerText().catch(() => '');
    if (/Không khả dụng|Unavailable|Hết hàng|Out of stock/i.test(rowText)) {
      console.error(`⚠️ Sản phẩm ID ${product.id} đang ở trạng thái: Không khả dụng (kho = 0)`);
      unavailable = true;
    }

    const RADIO = 'input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]';
    const radio = row.locator(RADIO).first();
    if (await radio.isVisible().catch(() => false)) {
      await radio.check({ force: true }).catch(() => radio.click({ force: true }));
    } else {
      // Radio vẽ bằng CSS, không có input -> bấm vào vòng tròn ở đầu dòng (bên trái, cùng hàng với ô ID)
      const pos = await idCell.evaluate((el) => {
        let r = el;
        const modalWidth = (el.closest('[role="dialog"]') || document.body).getBoundingClientRect().width;
        while (r.parentElement && r.getBoundingClientRect().width < modalWidth * 0.8) r = r.parentElement;
        const rect = r.getBoundingClientRect();
        const cell = el.getBoundingClientRect();
        return { x: rect.left + 20, y: cell.top + cell.height / 2 };
      });
      await page.mouse.click(pos.x, pos.y);
    }
    await page.waitForTimeout(1000);

    // Không có tên từ link (chỉ gửi ID) -> lấy tên đầy đủ ở dòng sản phẩm (ô tên dài nhất, không phải số)
    if (!product.title) {
      product.title = await idCell.evaluate((el) => {
        let r = el;
        const modalWidth = (el.closest('[role="dialog"]') || document.body).getBoundingClientRect().width;
        while (r.parentElement && r.getBoundingClientRect().width < modalWidth * 0.8) r = r.parentElement;
        const texts = [...r.querySelectorAll('*')]
          .map((n) => n.getAttribute('title') || (n.children.length === 0 ? n.textContent : ''))
          .map((t) => (t || '').trim())
          .filter((t) => t && !/^[\d.,\sđ₫%]+$/.test(t) && !/^(Đang hoạt động|Active)$/i.test(t));
        return texts.sort((a, b) => b.length - a.length)[0] || '';
      }).catch(() => '');
      if (product.title) console.error(`📦 Tên sản phẩm trong danh sách: ${product.title}`);
    }
    selected = true;
    console.error(`✅ Đã tick chọn sản phẩm ${product.id}`);
    break;
  }
  if (!selected) {
    await shot(page, screenshotsDir, 'product_not_found');
    // Đóng hộp thoại sản phẩm lại bằng nút Hủy để không che màn hình
    const cancelBtn = modal.getByRole('button', { name: /^(Hủy|Cancel)$/i }).first()
      .or(modal.locator('button').filter({ hasText: /^(Hủy|Cancel)$/i }).first());
    if (await cancelBtn.isVisible().catch(() => false)) await cancelBtn.click({ force: true }).catch(() => {});
    else {
      await modal.evaluate((el) => {
        const btn = [...el.querySelectorAll('button')].find((b) => /Hủy|Cancel/i.test(b.textContent || ''));
        if (btn) btn.click();
      }).catch(() => {});
      await page.keyboard.press('Escape').catch(() => {});
    }
    await modal.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    throw new Error(`Không tìm thấy sản phẩm ID ${product.id} trong "Trưng bày sản phẩm" và "Cửa hàng của tôi"`);
  }

  // Nút "Tiếp" mờ (disabled) cho tới khi tick -> đợi bật rồi mới bấm
  const nextBtn = modal.getByRole('button', { name: TXT.next }).last();
  const deadlineNext = Date.now() + 10000;
  while (Date.now() < deadlineNext && !(await isEnabled(nextBtn))) await page.waitForTimeout(300);
  if (!(await isEnabled(nextBtn))) {
    await shot(page, screenshotsDir, 'product_not_ticked');
    // Đóng modal lại bằng nút Hủy để không che màn hình
    const cancelBtn = modal.getByRole('button', { name: /^(Hủy|Cancel)$/i }).first()
      .or(modal.locator('button').filter({ hasText: /^(Hủy|Cancel)$/i }).first());
    if (await cancelBtn.isVisible().catch(() => false)) await cancelBtn.click({ force: true }).catch(() => {});
    else {
      await modal.evaluate((el) => {
        const btn = [...el.querySelectorAll('button')].find((b) => /Hủy|Cancel/i.test(b.textContent || ''));
        if (btn) btn.click();
      }).catch(() => {});
      await page.keyboard.press('Escape').catch(() => {});
    }
    await modal.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});

    if (unavailable) {
      throw new Error(`Sản phẩm ID ${product.id} đang ở trạng thái "Không khả dụng" (kho: 0) trên TikTok Shop nên TikTok không cho phép gắn liên kết vào video.`);
    }
    throw new Error('Đã tìm thấy sản phẩm nhưng tick không ăn (nút "Tiếp" vẫn mờ)');
  }
  await nextBtn.click();
  await page.waitForTimeout(2000);

  // Màn sửa tên hiển thị: luôn điền tên ngắn gọn (<= 30 ký tự, không cắt giữa chữ),
  // thay cho tên TikTok tự điền sẵn (thường bị cắt ngang chữ)
  const nameInput = page.locator('[role="dialog"] input[type="text"], [role="dialog"] input:not([type])').last();
  // Chỉ lấy nút "Thêm" TRONG hộp thoại (không lấy nhầm nút "+ Thêm" trên form phía sau)
  const addBtn = modal.getByRole('button', { name: TXT.addProduct }).last();
  await addBtn.waitFor({ state: 'visible', timeout: 15000 });
  // TikTok báo lỗi đỏ dưới ô tên, vd "Tên sản phẩm không được chứa các từ bị cấm"
  const nameError = modal.getByText(/(từ bị cấm|không được chứa|không hợp lệ|prohibited|not allowed|banned|invalid)/i).first();

  // Danh sách tên thử lần lượt: tên rút gọn -> bỏ dần từ cuối (từ bị cấm thường ở cuối, vd "Nhà Làm", "Đặc")
  const candidates = [];
  if (await nameInput.isVisible().catch(() => false)) {
    let current = (await nameInput.inputValue().catch(() => '')).trim();
    // Tên TikTok điền sẵn bị cắt ở 30 ký tự (thường giữa chữ) -> coi như bị hụt chữ cuối
    if (current.length >= 30) current += '…';
    const name = shortProductName(product.title || current);
    if (name) {
      const words = name.split(/\s+/);
      for (let n = words.length; n >= 2; n--) candidates.push(words.slice(0, n).join(' '));
    }
  }
  if (!candidates.length) candidates.push(null); // không có ô tên -> bấm Thêm luôn

  let added = false;
  for (const name of candidates) {
    if (name !== null) {
      await nameInput.fill(name);
      console.error(`🏷️ Tên hiển thị sản phẩm: "${name}"`);
      await page.waitForTimeout(800);
      if (await nameError.isVisible().catch(() => false)) {
        console.error(`   ⛔ TikTok không nhận tên này: ${(await nameError.innerText().catch(() => '')).trim()}`);
        continue;
      }
    }
    await addBtn.click();
    if (await modal.waitFor({ state: 'hidden', timeout: 6000 }).then(() => true).catch(() => false)) {
      added = true;
      break;
    }
    const err = await nameError.innerText().catch(() => '');
    console.error(`   ⛔ Bấm Thêm nhưng hộp thoại chưa đóng${err ? `: ${err.trim()}` : ''}`);
    if (name === null) break;
  }
  if (!added) {
    await shot(page, screenshotsDir, 'product_name_rejected');
    throw new Error(`TikTok không nhận tên hiển thị sản phẩm (đã thử: ${candidates.filter(Boolean).map((c) => `"${c}"`).join(', ')})`);
  }
  await page.waitForTimeout(1500);
  console.error('🔗 Đã gắn link sản phẩm vào video');
}

// Đổi ảnh bìa: Edit cover -> tab Upload cover -> chọn file -> Confirm. Lỗi thì bỏ qua (dùng ảnh bìa mặc định).
async function setCover(page, thumbnailPath) {
  const editBtn = page.getByText(TXT.editCover).first();
  await editBtn.waitFor({ state: 'visible', timeout: 20000 });
  await editBtn.click();
  await page.waitForTimeout(2000);

  const tab = page.getByText(TXT.uploadCoverTab).last();
  if (await tab.isVisible().catch(() => false)) await tab.click();
  await page.waitForTimeout(1000);

  const imageInput = page.locator('input[type="file"][accept*="image"]').last();
  if (await imageInput.count() > 0) {
    await imageInput.setInputFiles(thumbnailPath);
  } else {
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 10000 }),
      page.getByText(/(Upload|Tải lên|Chọn tệp|Select file)/i).last().click()
    ]);
    await chooser.setFiles(thumbnailPath);
  }
  await page.waitForTimeout(3000);

  const confirmBtn = page.getByRole('button', { name: TXT.confirm }).last();
  await confirmBtn.waitFor({ state: 'visible', timeout: 15000 });
  await confirmBtn.click();
  await page.waitForTimeout(2000);
}

const pad2 = (n) => String(n).padStart(2, '0');
const fmtDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const fmtTime = (d) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const fmtVN = (d) => `${fmtTime(d)} ngày ${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}`;

// TikTok chỉ cho lên lịch từ 15 phút tới 10 ngày sau, phút theo bước 5.
// Làm tròn lên bước 5 phút; sớm hơn mức tối thiểu thì dời tới giờ sớm nhất hợp lệ.
function normalizeSchedule(when) {
  const roundUp5 = (ms) => { const d = new Date(ms); d.setSeconds(0, 0); d.setMinutes(Math.ceil(d.getMinutes() / 5) * 5); return d; };
  const earliest = roundUp5(Date.now() + 20 * 60000); // chừa 5 phút cho các bước còn lại trước khi bấm Lên lịch
  const latest = new Date(Date.now() + 10 * 24 * 3600000 - 5 * 60000);
  let target = roundUp5(new Date(when).getTime());
  let note = null;
  if (target < earliest) {
    note = `Giờ hẹn ${fmtVN(new Date(when))} quá gần/đã qua (TikTok cần ít nhất 15 phút) -> dời sang ${fmtVN(earliest)}`;
    target = earliest;
  }
  if (target > latest) throw new Error(`TikTok chỉ cho hẹn giờ tối đa 10 ngày, giờ hẹn ${fmtVN(target)} quá xa`);
  return { target, note };
}


// ===== Giao diện hẹn giờ mới (12/2026): 3 dropdown "📅 8 tháng 12, 2026" | "🕐 16:25" | "(GMT+7) Giờ địa phương" =====
// Không còn 2 ô <input> nên bot tìm ô theo CHỮ hiển thị, bấm để mở lịch / danh sách giờ, rồi đọc lại chữ để xác nhận.

const VN_MONTHS_EN = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

// "8 tháng 12, 2026" | "Dec 8, 2026" | "2026-12-08" | "08/12/2026" -> { y, m, d }
function parseShownDate(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  let m = t.match(/(\d{1,2})\s*tháng\s*(\d{1,2})(?:,?\s*(\d{4}))?/i);
  if (m) return { d: +m[1], m: +m[2], y: m[3] ? +m[3] : null };
  m = t.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return { y: +m[1], m: +m[2], d: +m[3] };
  m = t.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return { d: +m[1], m: +m[2], y: +m[3] };
  m = t.match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s*(\d{4})/);
  if (m && VN_MONTHS_EN[m[1].toLowerCase()]) return { m: VN_MONTHS_EN[m[1].toLowerCase()], d: +m[2], y: +m[3] };
  return null;
}

// Tìm 3 ô trong vùng "Thời điểm đăng" và đánh dấu data-bot-sched="date|time" để Playwright bấm.
async function findScheduleTriggers(page) {
  return page.evaluate(() => {
    document.querySelectorAll('[data-bot-sched]').forEach((e) => e.removeAttribute('data-bot-sched'));
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
    };
    const txt = (el) => {
      const v = typeof el.value === 'string' ? el.value : '';
      return String(v || el.getAttribute('title') || el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    };
    const DATE_RE = /(\d{1,2}\s*tháng\s*\d{1,2})|(\d{4}-\d{1,2}-\d{1,2})|(\d{1,2}\/\d{1,2}\/\d{4})|([A-Za-z]{3}[a-z]*\.?\s+\d{1,2},?\s*\d{4})/i;
    const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;
    const TZ_RE = /GMT\s*[+-]\s*\d/i;
    // Cấu trúc thật (đã đối chiếu HTML TikTok Studio 12/2026):
    //   <div role="combobox" aria-label="Select date"> ... <span class="Picker__value">9 tháng 12, 2026</span>
    //   <div role="combobox" aria-label="Select time"> ... <span class="Picker__value">10:55</span>
    //   .timezone-select <input value="(GMT+7) Giờ địa phương">
    // Hộp combobox thật có thể có kích thước 0 (display:contents / con định vị tuyệt đối) -> coi là
    // hiện nếu chính nó hoặc 1 phần tử con hiện; không có cái nào hiện thì vẫn lấy cái đầu tiên.
    const byAria = (re) => {
      const all = [...document.querySelectorAll('[role="combobox"][aria-label]')]
        .filter((el) => re.test(el.getAttribute('aria-label') || ''));
      return all.find((el) => vis(el) || [...el.querySelectorAll('*')].some(vis)) || all[0];
    };
    const dateBox = byAria(/select date|chọn ngày/i);
    const timeBox = byAria(/select time|chọn giờ|chọn thời gian/i);
    if (dateBox && timeBox) {
      const value = (box) => txt(box.querySelector('.Picker__value') || box);
      const tzInput = document.querySelector('.timezone-select input, [class*="timezone" i] input');
      dateBox.setAttribute('data-bot-sched', 'date');
      timeBox.setAttribute('data-bot-sched', 'time');
      return { date: value(dateBox), time: value(timeBox), tz: tzInput ? txt(tzInput) : null, via: 'aria' };
    }

    // Dự phòng (giao diện khác): tìm theo chữ.
    // Khung schedule_container trên TikTok thật có thể chỉ bọc 2 nút "Bây giờ / Lên lịch", còn 3 ô
    // ngày / giờ / múi giờ nằm NGOÀI khung -> không giới hạn trong khung. Tìm trên cả trang, lấy ô
    // gần nhất NẰM DƯỚI nhãn "Thời điểm đăng" (trong khoảng 250px), giống vị trí trên giao diện.
    const label = [...document.querySelectorAll('body *')]
      .find((el) => vis(el) && el.children.length === 0 && /^(Thời điểm đăng|When to post)$/i.test(txt(el)));
    const container = document.querySelector('[data-e2e="schedule_container"]');
    const scope = label ? document.body : (container && vis(container) ? container : null);
    if (!scope) return null;
    const all = [...scope.querySelectorAll('*')].filter(vis);
    const lr = label ? label.getBoundingClientRect() : null;
    const near = (el) => {
      if (!lr) return 0;
      const r = el.getBoundingClientRect();
      const dy = r.top - lr.bottom;
      return dy >= -5 && dy <= 250 ? dy * 10 + Math.abs(r.left - lr.left) / 100 : Infinity;
    };
    // Phần tử SÂU NHẤT khớp (không có con nào cũng khớp), gần nhãn nhất
    const deepest = (re) => {
      const hits = all.filter((el) => re.test(txt(el)) && (el.tagName === 'INPUT' || (el.innerText || '').length < 60));
      const leaves = hits.filter((el) => !hits.some((o) => o !== el && el.contains(o)));
      const ranked = leaves.map((el) => [near(el), el]).filter(([d]) => d !== Infinity).sort((a, b) => a[0] - b[0]);
      return ranked.length ? ranked[0][1] : null;
    };
    const dateEl = deepest(DATE_RE);
    const timeEl = deepest(TIME_RE);
    const tzEl = deepest(TZ_RE);
    if (dateEl) dateEl.setAttribute('data-bot-sched', 'date');
    if (timeEl) timeEl.setAttribute('data-bot-sched', 'time');
    return {
      date: dateEl ? txt(dateEl) : null,
      time: timeEl ? txt(timeEl) : null,
      tz: tzEl ? txt(tzEl) : null
    };
  }).catch((e) => {
    lastFinderError = String(e.message).split('\n')[0].slice(0, 200);
    console.error(`⚠️ Lỗi khi dò ô ngày/giờ hẹn: ${lastFinderError}`);
    return null;
  }).then(async (t) => {
    if (t && t.date && t.time) return t;
    // Dự phòng không phụ thuộc page.evaluate: dùng locator Playwright theo aria-label
    const dateBox = page.locator('[role="combobox"][aria-label="Select date" i], [role="combobox"][aria-label*="chọn ngày" i]').first();
    const timeBox = page.locator('[role="combobox"][aria-label="Select time" i], [role="combobox"][aria-label*="chọn giờ" i]').first();
    if (!(await dateBox.count().catch(() => 0)) || !(await timeBox.count().catch(() => 0))) return t;
    const read = async (box) => {
      const v = box.locator('.Picker__value').first();
      const s = (await v.count().catch(() => 0)) ? await v.textContent({ timeout: 2000 }).catch(() => '') : await box.textContent({ timeout: 2000 }).catch(() => '');
      return String(s || '').replace(/\s+/g, ' ').trim();
    };
    await dateBox.evaluate((n) => n.setAttribute('data-bot-sched', 'date')).catch(() => {});
    await timeBox.evaluate((n) => n.setAttribute('data-bot-sched', 'time')).catch(() => {});
    const tzInput = page.locator('.timezone-select input, [class*="timezone" i] input').first();
    const tz = (await tzInput.count().catch(() => 0)) ? await tzInput.inputValue({ timeout: 2000 }).catch(() => null) : null;
    return { date: await read(dateBox), time: await read(timeBox), tz, via: 'locator' };
  });
}

let lastFinderError = null;

// Tóm tắt ngắn để đưa vào thông báo lỗi (gửi về Telegram) khi không nhận ra giao diện hẹn giờ
async function scheduleDiag(page, t) {
  const n = async (sel) => page.locator(sel).count().catch(() => -1);
  return [
    `dò=${t ? JSON.stringify(t).slice(0, 120) : 'null'}`,
    lastFinderError ? `lỗiDò=${lastFinderError}` : '',
    `combobox=${await n('[role="combobox"]')}`,
    `dateBox=${await n('[role="combobox"][aria-label="Select date" i]')}`,
    `timeBox=${await n('[role="combobox"][aria-label="Select time" i]')}`,
    `Picker__value=${await n('.Picker__value')}`,
    `frames=${page.frames().length}`
  ].filter(Boolean).join('; ');
}

// Lưu HTML vùng hẹn giờ + popup đang mở để sửa chính xác nếu TikTok lại đổi giao diện
async function dumpScheduleDom(page, dir) {
  const html = await page.evaluate(() => {
    const pick = [...document.querySelectorAll('[data-e2e="schedule_container"], [role="dialog"], [role="listbox"], [class*="popover" i], [class*="picker" i], [class*="calendar" i], [class*="dropdown" i]')]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
      .filter((el, i, arr) => !arr.some((o) => o !== el && o.contains(el)));
    const label = [...document.querySelectorAll('body *')].find((el) => el.children.length === 0 && /^(Thời điểm đăng|When to post)$/i.test((el.textContent || '').trim()));
    let area = label;
    for (let i = 0; area && i < 4; i++) area = area.parentElement;
    return [area, ...pick].filter(Boolean).map((el) => el.outerHTML.slice(0, 60000)).join('\n\n<!-- ======== -->\n\n');
  }).catch(() => '');
  // Lưu vào logs/ (nút "Hoàn thành" chỉ dọn screenshots/ và results/, nên file này còn giữ để gửi lại)
  const logDir = path.join(__dirname, 'logs');
  try { fs.mkdirSync(logDir, { recursive: true }); } catch (_) {}
  const rects = await page.evaluate(() => [...document.querySelectorAll('[role="combobox"], .Picker__value, .scheduled-picker, .scheduled-picker input')]
    .map((el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
      return `${el.tagName.toLowerCase()}${el.getAttribute('aria-label') ? `[${el.getAttribute('aria-label')}]` : ''}.${String(el.className || '').slice(0, 40)} ${Math.round(r.width)}x${Math.round(r.height)} display=${cs.display} vis=${cs.visibility}`; })
    .join('\n')).catch((e) => `lỗi: ${e.message}`);
  const file = path.join(fs.existsSync(logDir) ? logDir : (dir || __dirname), `tiktok_schedule_dom_${Date.now()}.html`);
  try { fs.writeFileSync(file, `<!-- KÍCH THƯỚC:\n${rects}\n-->\n${html || '(trống)'}`); } catch (_) {}
  return file;
}

// Bấm phần tử được đánh dấu bằng thuộc tính tạm data-bot-pick
async function clickMarked(page) {
  const el = page.locator('[data-bot-pick="1"]').first();
  await el.scrollIntoViewIfNeeded().catch(() => {});
  await el.click({ timeout: 3000 }).catch(() => el.evaluate((n) => n.click()));
  await page.evaluate(() => document.querySelectorAll('[data-bot-pick]').forEach((e) => e.removeAttribute('data-bot-pick'))).catch(() => {});
}

// Lịch đang mở: khối nhỏ nhất chứa >= 28 ô số ngày 1..31. Đọc tháng/năm đang hiển thị.
// action: 'read' | 'next' | 'prev' | { day }
async function calendarDo(page, action) {
  return page.evaluate((action) => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
    const leafs = [...document.querySelectorAll('body *')].filter((el) => el.children.length === 0 && vis(el) && /^\d{1,2}$/.test((el.textContent || '').trim()) && +el.textContent.trim() >= 1 && +el.textContent.trim() <= 31);
    // Ứng viên: tổ tiên chung nhỏ nhất của nhiều ô số
    let cal = null;
    for (const leaf of leafs) {
      for (let a = leaf.parentElement; a; a = a.parentElement) {
        const n = new Set(leafs.filter((l) => a.contains(l)).map((l) => l.textContent.trim())).size;
        if (n >= 28) { if (!cal || cal.contains(a)) cal = a; break; }
      }
    }
    if (!cal) return { ok: false, reason: 'không thấy lịch' };
    // Tiêu đề tháng: tìm trong lịch và vùng cha gần (header có thể nằm ngoài lưới ngày)
    let box = cal;
    for (let i = 0; i < 3 && box.parentElement; i++) {
      if (/(tháng\s*\S+\s+(?:\S+\s+)?\d{4}|\d{1,2}\s*\/\s*\d{4}|January|February|March|April|May|June|July|August|September|October|November|December)/i.test(box.innerText)) break;
      box = box.parentElement;
    }
    const head = box.innerText.replace(/\s+/g, ' ');
    const EN = ['january','february','march','april','may','june','july','august','september','october','november','december'];
    let mm = null; let yy = null;
    // Tháng viết bằng chữ: "Tháng Mười Hai 2026" (ghép dài trước: "Mười Hai" trước "Mười"/"Hai")
    const VN = [['mười hai', 12], ['mười một', 11], ['mười', 10], ['một', 1], ['hai', 2], ['ba', 3], ['tư', 4], ['bốn', 4],
      ['năm', 5], ['sáu', 6], ['bảy', 7], ['tám', 8], ['chín', 9]];
    const low = head.normalize('NFC').toLowerCase();
    const vw = low.match(/tháng\s+(mười hai|mười một|mười|một|hai|ba|tư|bốn|năm|sáu|bảy|tám|chín)\s*,?\s*(\d{4})/);
    let m = low.match(/tháng\s*(\d{1,2})[,\s/]*(\d{4})/i) || low.match(/(\d{1,2})\s*\/\s*(\d{4})/);
    if (vw) { mm = VN.find(([w]) => w === vw[1])[1]; yy = +vw[2]; } else if (m) { mm = +m[1]; yy = +m[2]; } else {
      m = head.match(/(January|February|March|April|May|June|July|August|September|October|November|December)\s*,?\s*(\d{4})/i);
      if (m) { mm = EN.indexOf(m[1].toLowerCase()) + 1; yy = +m[2]; }
    }
    if (action === 'read') return { ok: true, month: mm, year: yy };

    if (action === 'next' || action === 'prev') {
      // Nút chuyển tháng: phần tử bấm được trong header (không phải ô ngày), trái = trước, phải = sau
      const calTop = cal.getBoundingClientRect().top;
      const btns = [...box.querySelectorAll('button, [role="button"], svg, [class*="arrow" i], [class*="icon" i]')]
        .filter((el) => vis(el) && !/^\d{1,2}$/.test((el.textContent || '').trim()) && el.getBoundingClientRect().top <= calTop + 40)
        .map((el) => el.closest('button, [role="button"]') || el);
      if (btns.length < 1) return { ok: false, reason: 'không thấy nút chuyển tháng' };
      btns.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      (action === 'next' ? btns[btns.length - 1] : btns[0]).setAttribute('data-bot-pick', '1');
      return { ok: true };
    }

    // Chọn ngày: ô số khớp, không bị khóa, không phải ngày của tháng trước/sau
    const BAD = /(disabled|invalid|outside|other|prev|next|gray|grey|muted|not-current)/i;
    const cells = leafs.filter((l) => cal.contains(l) && +l.textContent.trim() === action.day);
    const ok = cells.filter((l) => {
      for (let a = l; a && a !== cal; a = a.parentElement) {
        if (a.getAttribute('aria-disabled') === 'true' || a.disabled || BAD.test(String(a.className || ''))) return false;
      }
      return true;
    });
    // Ngày 1-6 có thể trùng ngày đầu tháng sau ở cuối lưới; ngày 23-31 trùng tháng trước ở đầu lưới
    const pick = ok.length > 1 ? (action.day > 15 ? ok[ok.length - 1] : ok[0]) : ok[0];
    if (!pick) return { ok: false, reason: `ngày ${action.day} đang bị khóa / không có trong lịch` };
    (pick.closest('button, [role="button"], [role="gridcell"], td') || pick).setAttribute('data-bot-pick', '1');
    return { ok: true };
  }, action);
}

// Danh sách giờ đang mở: ưu tiên mục "HH:mm"; nếu là 2 cột cuộn thì chọn giờ ở cột trái, phút ở cột phải
async function timeListPick(page, hh, mm, part) {
  return page.evaluate(([hh, mm, part]) => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
    const trigger = document.querySelector('[data-bot-sched="time"]');
    const leafs = [...document.querySelectorAll('body *')].filter((el) => el.children.length === 0 && (vis(el) || el.closest('[style*="overflow"], [class*="scroll" i], [class*="list" i], [role="listbox"]')));
    const notTrigger = (el) => !(trigger && (trigger === el || trigger.contains(el) || el.contains(trigger)));
    const mark = (el) => { (el.closest('[role="option"], li, button') || el).setAttribute('data-bot-pick', '1'); return true; };
    if (part === 'full') {
      const full = leafs.find((el) => notTrigger(el) && (el.textContent || '').trim() === `${hh}:${mm}`);
      return full ? { ok: true, mode: 'full', done: mark(full) } : { ok: false };
    }
    // Hai cột: gom ô "00".."59" theo cột (cùng tổ tiên cuộn), cột ít phần tử (<=24) là giờ
    const two = leafs.filter((el) => notTrigger(el) && /^\d{2}$/.test((el.textContent || '').trim()));
    const groups = new Map();
    for (const el of two) {
      let col = el.parentElement;
      for (let i = 0; col && i < 4; i++, col = col.parentElement) {
        const n = two.filter((o) => col.contains(o)).length;
        if (n >= 12) break;
      }
      if (!col) continue;
      if (!groups.has(col)) groups.set(col, []);
      groups.get(col).push(el);
    }
    const cols = [...groups.entries()].filter(([, v]) => v.length >= 12)
      .sort((a, b) => a[0].getBoundingClientRect().left - b[0].getBoundingClientRect().left);
    if (cols.length < 2) return { ok: false, reason: `không thấy 2 cột giờ/phút (thấy ${cols.length})` };
    const [hourCol, minCol] = cols;
    const want = part === 'hour' ? hh : mm;
    const el = (part === 'hour' ? hourCol : minCol)[1].find((e) => e.textContent.trim() === want);
    if (!el) return { ok: false, reason: `không có ${part === 'hour' ? 'giờ' : 'phút'} ${want} trong danh sách` };
    return { ok: true, mode: 'columns', done: mark(el) };
  }, [hh, mm, part]);
}

// Bấm ô ngày/giờ đã đánh dấu; hộp 0x0 thì bấm phần tử con đang hiện, cuối cùng mới click bằng DOM
async function clickSched(page, kind) {
  const box = page.locator(`[data-bot-sched="${kind}"]`).first();
  if (await box.click({ timeout: 3000 }).then(() => true).catch(() => false)) return;
  const inner = box.locator('.Picker__value, span, div').filter({ visible: true }).first();
  if (await inner.click({ timeout: 3000 }).then(() => true).catch(() => false)) return;
  await box.evaluate((n) => {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) n.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    n.click();
  });
}

async function setScheduleDropdown(page, target, screenshotsDir) {
  const fail = async (msg) => {
    const dom = await dumpScheduleDom(page, screenshotsDir);
    throw new Error(`${msg} (đã lưu cấu trúc trang: ${dom})`);
  };
  const want = { y: target.getFullYear(), m: target.getMonth() + 1, d: target.getDate() };
  const wantTime = fmtTime(target);
  // Ô ngày có thể bị cắt chữ ("9 tháng 12, 20…") -> thiếu năm thì chỉ so ngày + tháng (hẹn tối đa 10 ngày nên không nhầm năm)
  const sameDate = (a) => a && (a.y == null || a.y === want.y) && a.m === want.m && a.d === want.d;

  let t = await findScheduleTriggers(page);
  if (!t || !t.date || !t.time) await fail(`Không tìm thấy ô ngày/giờ hẹn kiểu mới (ngày: ${t?.date || '-'}, giờ: ${t?.time || '-'})`);

  // Múi giờ trên TikTok phải trùng múi giờ máy chạy bot, nếu không video sẽ đăng lệch giờ
  if (t.tz) {
    const m = t.tz.match(/GMT\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?/i);
    if (m) {
      const tikTokOffset = (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0));
      const localOffset = -new Date().getTimezoneOffset();
      if (tikTokOffset !== localOffset) {
        await fail(`Múi giờ trên TikTok là ${t.tz} nhưng máy chạy bot là GMT${localOffset >= 0 ? '+' : ''}${localOffset / 60}; dừng để tránh đăng sai giờ`);
      }
    }
  }

  // --- Ngày ---
  if (!sameDate(parseShownDate(t.date))) {
    await clickSched(page, 'date');
    await page.waitForTimeout(800);
    let cur = await calendarDo(page, 'read');
    if (!cur.ok) await fail(`Bấm ô ngày nhưng ${cur.reason}`);
    if (!cur.month || !cur.year) {
      // Không đọc được tháng đang hiện: chỉ chọn tiếp khi đích cùng tháng với ô ngày hiện tại, nếu không dừng (tránh chọn nhầm tháng)
      const shown = parseShownDate(t.date);
      if (!shown || shown.m !== want.m) await fail('Không đọc được tháng đang hiển thị trên lịch');
    }
    if (cur.month && cur.year) {
      const diff = (want.y * 12 + want.m) - (cur.year * 12 + cur.month);
      for (let i = 0; i < Math.abs(diff); i++) {
        const nav = await calendarDo(page, diff > 0 ? 'next' : 'prev');
        if (!nav.ok) await fail(`Không chuyển được tháng: ${nav.reason}`);
        await clickMarked(page);
        await page.waitForTimeout(500);
      }
    }
    const dayRes = await calendarDo(page, { day: want.d });
    if (!dayRes.ok) await fail(`Không chọn được ngày: ${dayRes.reason}`);
    await clickMarked(page);
    await page.waitForTimeout(800);
    t = await findScheduleTriggers(page);
    if (!sameDate(parseShownDate(t?.date))) await fail(`Chọn ngày hẹn không được (muốn ${fmtDate(target)}, ô đang là "${t?.date}")`);
  }

  // --- Giờ ---
  if (t.time !== wantTime) {
    await clickSched(page, 'time');
    await page.waitForTimeout(800);
    const hh = pad2(target.getHours());
    const mm = pad2(target.getMinutes());
    const full = await timeListPick(page, hh, mm, 'full');
    if (full.ok) {
      await clickMarked(page);
    } else {
      const h = await timeListPick(page, hh, mm, 'hour');
      if (!h.ok) await fail(`Không chọn được giờ: ${h.reason}`);
      await clickMarked(page);
      await page.waitForTimeout(500);
      const mi = await timeListPick(page, hh, mm, 'minute');
      if (!mi.ok) await fail(`Không chọn được phút: ${mi.reason}`);
      await clickMarked(page);
    }
    await page.waitForTimeout(800);
    t = await findScheduleTriggers(page);
    // Popup giờ còn mở thì đóng bằng cách bấm vào nhãn "Thời điểm đăng"
    await page.getByText(/^(Thời điểm đăng|When to post)$/i).first().click({ timeout: 2000 }).catch(() => {});
    await page.waitForTimeout(500);
    t = (await findScheduleTriggers(page)) || t;
    if (t?.time !== wantTime) await fail(`Chọn giờ hẹn không được (muốn ${wantTime}, ô đang là "${t?.time}")`);
  }

  console.error(`⏰ Đã đặt lịch đăng (giao diện mới): ${t.time} — ${t.date}${t.tz ? ` — ${t.tz}` : ''}`);
}

// "Thời điểm đăng" -> Lên lịch -> chọn ngày trong lịch -> chọn giờ/phút trong 2 cột cuộn. Kiểm tra lại giá trị ô.
async function setSchedule(page, target, screenshotsDir) {
  // 1. Tìm và click trực tiếp vào nhãn/chữ "Lên lịch" để kích hoạt React state.
  // Tuyệt đối không dùng .check({ force: true }) trên thẻ input radio ẩn vì React không nhận event click.
  const scheduleRadio = page.locator('[data-e2e="schedule_container"]').getByText(/^(Lên lịch|Schedule)$/i).last()
    .or(page.locator('label, [class*="radio" i], [role="radio"]').filter({ hasText: /^(Lên lịch|Schedule)$/i }).last())
    .or(page.getByText(/^(Lên lịch|Schedule)$/i).last());

  await scheduleRadio.scrollIntoViewIfNeeded().catch(() => {});
  await scheduleRadio.click({ force: true }).catch(() => {});
  await page.waitForTimeout(1000);

  const container = page.locator('[data-e2e="schedule_container"]')
    .or(page.locator('.schedule-container, [class*="schedule" i]'))
    .first();

  // Giao diện mới: ngày/giờ là dropdown (không phải 2 ô input) -> xử lý riêng.
  // Đợi tối đa 10s để biết đang là giao diện nào.
  // Bấm lại "Lên lịch" nếu lần bấm đầu chưa ăn (radio thật là input value="schedule" trong schedule_container)
  const reclickSchedule = async () => {
    const radio = page.locator('input[type="radio"][value="schedule"]').first();
    if (await radio.count().catch(() => 0)) {
      const label = radio.locator('xpath=ancestor::label[1]');
      if (await label.count().catch(() => 0)) await label.click({ timeout: 3000 }).catch(() => {});
      else await radio.click({ force: true, timeout: 3000 }).catch(() => {});
    } else {
      await scheduleRadio.click({ force: true, timeout: 3000 }).catch(() => {});
    }
  };
  let lastT = null;
  for (let i = 0; i < 20; i++) {
    if (i === 4 || i === 10) await reclickSchedule();
    const t = await findScheduleTriggers(page);
    lastT = t;
    if (t && t.date && t.time) {
      const legacyInputs = await container.locator('.scheduled-picker input').filter({ visible: true }).count().catch(() => 0);
      if (legacyInputs < 2) return setScheduleDropdown(page, target, screenshotsDir);
      break;
    }
    if (await container.locator('.scheduled-picker input').filter({ visible: true }).count().catch(() => 0) >= 2) break;
    await page.waitForTimeout(500);
  }

  // Đợi các ô input chọn ngày & giờ xuất hiện
  let inputs = container.locator('.scheduled-picker input, [class*="picker" i] input, input[type="text"]').filter({ visible: true });
  try {
    await inputs.first().waitFor({ state: 'visible', timeout: 5000 });
  } catch (_) {
    // Nếu chưa hiện, thử click radio button hoặc label một lần nữa
    const radioInput = container.locator('input[type="radio"]').last();
    if (await radioInput.isVisible().catch(() => false)) {
      await radioInput.click({ force: true }).catch(() => {});
    } else {
      await page.getByText(/^(Lên lịch|Schedule)$/i).last().click({ force: true }).catch(() => {});
    }
    await inputs.first().waitFor({ state: 'visible', timeout: 8000 });
  }

  const count = await inputs.count();
  if (count < 2) {
    // Ô ngày/giờ kiểu mới có thể chỉ hiện sau lần bấm lại ở trên -> dò lại trước khi báo lỗi
    for (let i = 0; i < 6; i++) {
      const t = await findScheduleTriggers(page);
      lastT = t;
      if (t && t.date && t.time) return setScheduleDropdown(page, target, screenshotsDir);
      await page.waitForTimeout(500);
    }
    const diag = await scheduleDiag(page, lastT);
    const dom = await dumpScheduleDom(page, screenshotsDir);
    throw new Error(`Không tìm thấy đủ 2 ô ngày & giờ hẹn (chỉ thấy ${count} ô; đã lưu cấu trúc trang: ${dom}) [chẩn đoán: ${diag}]`);
  }

  let timeInput = null;
  let dateInput = null;

  for (let i = 0; i < count; i++) {
    const inp = inputs.nth(i);
    const val = (await inp.inputValue().catch(() => '')).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(val) || val.includes('-')) {
      dateInput = inp;
    } else if (/^\d{1,2}:\d{2}$/.test(val) || val.includes(':')) {
      timeInput = inp;
    }
  }

  if (!dateInput && !timeInput) {
    timeInput = inputs.nth(0);
    dateInput = inputs.nth(1);
  } else if (!dateInput) {
    dateInput = (timeInput === inputs.nth(0)) ? inputs.nth(1) : inputs.nth(0);
  } else if (!timeInput) {
    timeInput = (dateInput === inputs.nth(0)) ? inputs.nth(1) : inputs.nth(0);
  }

  const closePicker = () => page.locator('body').click({ position: { x: 10, y: 10 } }).catch(() => {});

  // Ngày: chuyển tháng bằng mũi tên (so với ngày đang chọn), rồi bấm ô ngày "valid"
  const wantDate = fmtDate(target);
  if ((await dateInput.inputValue()) !== wantDate) {
    await dateInput.click();
    const cal = container.locator('.calendar-wrapper, [class*="calendar" i]').first();
    await cal.waitFor({ state: 'visible', timeout: 5000 });
    const [cy, cm] = (await dateInput.inputValue()).split('-').map(Number);
    const diff = (target.getFullYear() * 12 + target.getMonth() + 1) - (cy * 12 + cm);
    for (let i = 0; i < Math.abs(diff); i++) {
      const arrows = cal.locator('.month-header-wrapper .arrow, [class*="arrow" i]');
      await (diff > 0 ? arrows.last() : arrows.first()).click();
      await page.waitForTimeout(400);
    }
    await cal.locator('span.day.valid, [class*="day" i]:not([class*="disabled" i])').filter({ hasText: new RegExp(`^${target.getDate()}$`) }).first().click();
    await page.waitForTimeout(800);
    if (await cal.isVisible().catch(() => false)) await closePicker();
  }
  const gotDate = await dateInput.inputValue();
  if (gotDate !== wantDate) throw new Error(`Chọn ngày hẹn giờ không được (muốn ${wantDate}, ô đang là ${gotDate})`);

  // Giờ: cột trái = giờ (00-23), cột phải = phút (00, 05, ..., 55)
  const wantTime = fmtTime(target);
  if ((await timeInput.inputValue()) !== wantTime) {
    await timeInput.click();
    const picker = container.locator('.tiktok-timepicker-time-picker-container, [class*="timepicker" i], [class*="time-picker" i]').first();
    await picker.waitFor({ state: 'visible', timeout: 5000 });
    const pick = async (side, value) => {
      const opt = picker.locator(`.tiktok-timepicker-option-text.tiktok-timepicker-${side}, [class*="${side}" i] [class*="option" i], [class*="option" i]`).filter({ hasText: new RegExp(`^${value}$`) }).first();
      await opt.scrollIntoViewIfNeeded();
      await opt.click();
      await page.waitForTimeout(500);
    };
    await pick('left', pad2(target.getHours()));
    await pick('right', pad2(target.getMinutes()));
    if (await picker.isVisible().catch(() => false)) await closePicker();
    await page.waitForTimeout(500);
  }
  const gotTime = await timeInput.inputValue();
  if (gotTime !== wantTime) throw new Error(`Chọn giờ hẹn không được (muốn ${wantTime}, ô đang là ${gotTime})`);
  console.error(`⏰ Đã đặt lịch đăng: ${gotTime} ${gotDate}`);
}

/**
 * Đăng video lên TikTok Studio.
 * scheduleAt: Date -> dùng "Lên lịch" của TikTok để hẹn giờ đăng; bỏ trống -> đăng ngay.
 * @param {{videoPath: string, thumbnailPath?: string, caption?: string, product?: {id: string, title?: string}, scheduleAt?: Date|null, autoPost?: boolean, onProgress?: (msg: string) => void}} opts
 */
async function uploadToTikTok({ videoPath, thumbnailPath, caption = '', product = null, scheduleAt = null, autoPost = AUTO_POST, onProgress = () => {} }) {
  if (!videoPath || !fs.existsSync(videoPath)) throw new Error(`Không tìm thấy video: ${videoPath}`);
  if (!/\.(mp4|mov|webm)$/i.test(videoPath)) throw new Error(`File video phải là .mp4/.mov/.webm, đang là: ${path.basename(videoPath)}`);
  const screenshotsDir = path.join(__dirname, 'screenshots');
  fs.mkdirSync(screenshotsDir, { recursive: true });

  // Duyệt tay phải hiện cửa sổ để người dùng có thể bấm Đăng, dù cấu hình mặc định chạy ẩn.
  const headless = autoPost ? HEADLESS : false;
  console.error(`🚀 Mở Chrome TikTok (${headless ? 'chạy ẩn' : 'hiện cửa sổ'}, ${autoPost ? 'tự đăng' : 'chờ duyệt tay'})...`);
  // Chờ duyệt tay -> cửa sổ phải hiện trên màn hình thật để bạn bấm đăng
  const { context, page } = await launchTikTok({ headless, onScreen: !autoPost });
  let closedByUser = false;
  context.on('close', () => { closedByUser = true; });

  const warnings = [];
  try {
    await page.goto(TIKTOK_UPLOAD_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(5000);

    if (!(await isTikTokLoggedIn(context, page))) {
      const screenshotPath = await shot(page, screenshotsDir, 'login_required');
      await context.close();
      return { success: false, message: 'TikTok chưa đăng nhập hoặc phiên hết hạn. Chạy: node login_tiktok.js', screenshotPath };
    }
    await dismissPopups(page);

    // 1. Chọn video
    console.error(`📤 Tải video lên TikTok: ${videoPath}`);
    const videoInput = page.locator('input[type="file"][accept*="video"]').or(page.locator('input[type="file"]')).first();
    await videoInput.waitFor({ state: 'attached', timeout: 30000 });
    await videoInput.setInputFiles(videoPath);
    onProgress('📤 Đang tải video lên TikTok...');

    // 2. Đợi TikTok tải lên + xử lý xong (nút Đăng bật lên)
    const deadline = Date.now() + PROCESS_TIMEOUT_MS;
    const submitReady = async () => {
      const s = await locateSubmitButton(page);
      return !!s && await isEnabled(s.btn);
    };
    while (Date.now() < deadline) {
      await dismissPopups(page);
      if (await submitReady()) break;
      await page.waitForTimeout(3000);
    }
    if (!(await submitReady())) throw new Error('TikTok xử lý video quá lâu, nút Đăng chưa bật');
    console.error('✅ TikTok đã nhận video');

    // 3. Caption
    if (caption.trim()) {
      console.error('📝 Điền caption...');
      await fillCaption(page, caption.trim());
    }

    // 3b. Gắn link sản phẩm TikTok Shop. Lỗi thì KHÔNG tự đăng (video bán hàng mà thiếu link là mất đơn)
    let productError = null;
    if (product && product.id) {
      console.error(`🔗 Gắn sản phẩm ${product.id}...`);
      try {
        await addProductLink(page, product, screenshotsDir);
      } catch (e) {
        console.error('⚠️ Không gắn được sản phẩm:', e.message);
        productError = e.message.split('\n')[0];
        warnings.push(`Không gắn được link sản phẩm: ${productError}`);
        // Đóng hết hộp thoại còn mở (có thể có nhiều lớp), nếu không lớp phủ sẽ chặn bước đổi ảnh bìa
        for (let i = 0; i < 4; i++) {
          const openCancel = page.locator('[role="dialog"] button').filter({ visible: true })
            .filter({ hasText: /^(Hủy|Cancel)$/i }).last();
          if (!(await openCancel.isVisible().catch(() => false))) break;
          await openCancel.click({ force: true }).catch(() => {});
          await page.waitForTimeout(800);
        }
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(1000);
        await shot(page, screenshotsDir, 'product_failed');
      }
    }

    // 4. Ảnh bìa: Đã bỏ bước cài đặt ảnh bìa theo yêu cầu (TikTok tự dùng ảnh bìa mặc định từ video)

    // 4b. Hẹn giờ đăng bằng "Lên lịch" của TikTok. Lỗi thì KHÔNG đăng (tránh đăng sai giờ)
    let scheduledFor = null;
    let scheduleError = null;
    if (scheduleAt) {
      try {
        const { target, note } = normalizeSchedule(scheduleAt);
        if (note) {
          console.error(`⚠️ ${note}`);
          warnings.push(note);
        }
        console.error(`⏰ Hẹn giờ đăng TikTok: ${fmtVN(target)}...`);
        await setSchedule(page, target, screenshotsDir);
        scheduledFor = target;
      } catch (e) {
        console.error('⚠️ Không hẹn giờ được:', e.message);
        scheduleError = e.message.split('\n')[0];
        await shot(page, screenshotsDir, 'schedule_failed');
      }
    }

    const filledShot = await shot(page, screenshotsDir, 'filled');
    const blockReason = productError
      ? `Không gắn được sản phẩm nên bot KHÔNG đăng. ${productError}`
      : scheduleError ? `Không hẹn giờ đăng được nên bot KHÔNG đăng. ${scheduleError}` : null;

    // 5a. Chạy ẩn mà không đủ điều kiện tự đăng -> không có cửa sổ để duyệt tay, đóng luôn và báo qua log.
    // (Chế độ duyệt tay luôn mở cửa sổ ở trên, nên chỉ còn trường hợp lỗi bắt buộc.)
    // Tự đăng mà chạy trên màn hình ảo (VIRTUAL_DISPLAY) thì cũng không có cửa sổ để bạn duyệt -> xử lý như chạy ẩn
    const canReview = !headless && (!autoPost || !process.env.VIRTUAL_DISPLAY);
    if (!canReview && (!autoPost || blockReason)) {
      const reason = blockReason || 'đang ở chế độ duyệt tay nên bot không bấm Đăng';
      // Không gửi onProgress: lý do đã nằm trong message trả về (tránh gửi trùng 2 tin)
      console.error(`⛔ ${reason}. Xem ảnh: ${filledShot}`);
      await context.close();
      return {
        success: false,
        posted: false,
        message: `Chưa đăng TikTok: ${reason}` + (warnings.length ? `\n⚠️ ${warnings.join('\n⚠️ ')}` : ''),
        screenshotPath: filledShot
      };
    }

    // 5b. Có cửa sổ trình duyệt + chế độ duyệt hoặc gắn sản phẩm lỗi:
    // để bạn tự kiểm tra, bấm Đăng rồi đóng trình duyệt
    if (!autoPost || blockReason) {
      if (blockReason) onProgress(`⚠️ ${blockReason}`);
      console.error('⏸️ Chế độ duyệt tay -> đợi bạn kiểm tra và tự bấm Đăng, rồi đóng trình duyệt');
      onProgress('⏸️ Đã điền sẵn video + caption trên TikTok. Vào máy kiểm tra, tự bấm ĐĂNG/LÊN LỊCH rồi đóng trình duyệt (tối đa 30 phút).');
      const reviewDeadline = Date.now() + REVIEW_TIMEOUT_MS;
      while (!closedByUser && Date.now() < reviewDeadline) await new Promise((r) => setTimeout(r, 2000));
      if (!closedByUser) await context.close();
      return {
        success: true,
        message: 'Đã điền sẵn bài đăng TikTok cho bạn duyệt' + (warnings.length ? `\n⚠️ ${warnings.join('\n⚠️ ')}` : ''),
        screenshotPath: filledShot,
        posted: false
      };
    }

    // 5c. Tự đăng (hoặc tự bấm "Lên lịch" nếu có hẹn giờ)
    console.error(scheduledFor ? `🚀 Bấm Lên lịch (đăng lúc ${fmtVN(scheduledFor)})...` : '🚀 Bấm Đăng...');
    const submitted = await clickSubmit(page, screenshotsDir);
    if (scheduledFor && !/(lên lịch|schedule|hẹn giờ|đặt lịch)/i.test(submitted.text)) {
      // Đã đặt giờ mà nút vẫn là "Đăng" -> TikTok có thể chưa nhận chế độ hẹn giờ; ghi lại để kiểm tra
      console.error(`⚠️ Đã đặt lịch nhưng nút bấm có chữ "${submitted.text}" (không phải "Lên lịch")`);
      warnings.push(`Nút bấm là "${submitted.text}" thay vì "Lên lịch", kiểm tra lại giờ đăng trên TikTok Studio`);
    }
    let posted = false;
    const postDeadline = Date.now() + 4 * 60000;
    const resubmitAt = Date.now() + 20000;
    let resubmitted = false;
    let lastLogTime = 0;
    while (Date.now() < postDeadline) {
      // Lỡ mở hộp "Hủy bỏ bài đăng này?" -> giữ bài (Tiếp tục chỉnh sửa) rồi bấm Đăng/Lên lịch lại
      const discardBox = page.locator('[role="dialog"], [aria-modal="true"]').filter({ visible: true }).filter({ hasText: TXT.discardDialog }).first();
      if (await discardBox.isVisible().catch(() => false)) {
        console.error('⚠️ Đang mở hộp "Hủy bỏ bài đăng này?" -> bấm "Tiếp tục chỉnh sửa" rồi bấm Đăng lại');
        await discardBox.getByRole('button', { name: TXT.keepEditing }).first().click().catch(() => {});
        await page.waitForTimeout(1000);
        await clickSubmit(page, screenshotsDir, 20000).catch((e) => console.error(`   ${e.message.split('\n')[0]}`));
        await page.waitForTimeout(2000);
        continue;
      }
      // Hộp thoại xác nhận sau khi bấm (với lịch hẹn, nút trong hộp thoại thường là "Lên lịch")
      const dialogBtn = page.locator('[role="dialog"], [aria-modal="true"]').filter({ visible: true })
        .getByRole('button', { name: TXT.confirmSubmit }).last();
      if (await dialogBtn.isVisible().catch(() => false)) {
        const t = (await dialogBtn.innerText().catch(() => '')).trim();
        console.error(`🖱️ Bấm xác nhận trong hộp thoại: "${t}"`);
        await dialogBtn.click().catch(() => dialogBtn.evaluate((el) => el.click()).catch(() => {}));
      }
      const postNow = page.getByRole('button', { name: TXT.postNow }).filter({ visible: true }).first();
      if (await postNow.isVisible().catch(() => false)) await postNow.click().catch(() => {});

      // Sau 20s vẫn còn nguyên form, nút còn bật, không có hộp thoại -> lần bấm trước không ăn, bấm lại 1 lần
      if (!resubmitted && Date.now() > resubmitAt) {
        const again = await locateSubmitButton(page);
        const dialogOpen = await page.locator('[role="dialog"], [aria-modal="true"]').filter({ visible: true }).count().catch(() => 0);
        if (again && !dialogOpen && await isEnabled(again.btn)) {
          resubmitted = true;
          console.error(`⚠️ TikTok chưa phản hồi sau 20 giây, bấm lại nút "${again.text}"...`);
          await again.btn.click({ timeout: 5000 }).catch(() => again.btn.evaluate((el) => el.click()).catch(() => {}));
        }
      }

      const isContentUrl = /\/tiktokstudio\/content/.test(page.url());
      const hasPostedText = await page.getByText(TXT.posted).first().isVisible().catch(() => false);
      const hasSuccessBtn = await page.getByRole('button', {
        name: /^(Quản lý bài đăng|Manage posts|Tải lên video khác|Upload another video|Xem bài đăng|View post)$/i
      }).first().isVisible().catch(() => false);

      if (isContentUrl || hasPostedText || hasSuccessBtn) {
        posted = true;
        break;
      }

      if (Date.now() - lastLogTime > 15000) {
        lastLogTime = Date.now();
        console.error('⏳ Đang chờ TikTok hoàn tất đăng (máy chủ đang xử lý video)...');
      }

      await page.waitForTimeout(2000);
    }

    const doneMsg = scheduledFor
      ? `Đã lên lịch đăng video TikTok lúc ${fmtVN(scheduledFor)}!`
      : 'Đã đăng video lên TikTok!';
    const unknownMsg = `Đã bấm ${scheduledFor ? 'Lên lịch' : 'Đăng'} nhưng chưa xác nhận được là thành công, kiểm tra lại TikTok Studio`;
    console.error(posted ? `🎉 ${doneMsg}` : `❓ ${unknownMsg}`);
    const screenshotPath = await shot(page, screenshotsDir, posted ? 'posted' : 'post_unknown');
    await context.close();
    return {
      success: posted,
      posted,
      scheduledFor,
      message: (posted ? doneMsg : unknownMsg)
        + (warnings.length ? `\n⚠️ ${warnings.join('\n⚠️ ')}` : ''),
      screenshotPath
    };
  } catch (error) {
    console.error('❌ Lỗi đăng TikTok:', error.message);
    const screenshotPath = await shot(page, screenshotsDir, 'error');
    if (!closedByUser) await context.close().catch(() => {});
    return { success: false, posted: false, message: `Lỗi đăng TikTok: ${String(error.message).split('\n')[0].slice(0, 300)}`, screenshotPath };
  }
}

// Tìm video / caption trong 1 thư mục kết quả (ưu tiên video 1080p nếu có)
function loadResultDir(dir) {
  const files = fs.readdirSync(dir);
  const find = (re) => files.find((f) => re.test(f));
  const v1080 = find(/1080/i);
  const vOrig = find(/original/i);
  const video = v1080 || vOrig || find(/^video\./) || files.find((f) => /\.(mp4|mov|webm)$/i.test(f));
  const caption = find(/^caption\.txt$/);
  return {
    videoPath: video && path.join(dir, video),
    caption: caption ? fs.readFileSync(path.join(dir, caption), 'utf8') : ''
  };
}

module.exports = { uploadToTikTok, loadResultDir, addProductLink, setSchedule, normalizeSchedule, parseShownDate, locateSubmitButton, clickSubmit };

// Giờ hẹn dạng "HH:mm" (hôm nay, qua rồi thì ngày mai) hoặc "YYYY-MM-DD HH:mm"
function parseScheduleArg(text) {
  let m = String(text).trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  m = String(text).trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const d = new Date();
  d.setHours(+m[1], +m[2], 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d;
}

// Chạy riêng:  node tiktok_upload.js [results/result_xxx] ["link hoặc ID sản phẩm"] ["HH:mm" | "YYYY-MM-DD HH:mm"]
//              (không truyền thư mục thì lấy kết quả mới nhất; có giờ thì hẹn giờ đăng trên TikTok)
if (require.main === module) {
  const args = process.argv.slice(2);
  const isProduct = (a) => /tiktok\.com/i.test(a) || /^\d{15,22}$/.test(a);
  const scheduleArg = args.find((a) => parseScheduleArg(a));
  const scheduleAt = scheduleArg ? parseScheduleArg(scheduleArg) : null;
  let dir = args.find((a) => !isProduct(a) && a !== scheduleArg);
  const productArg = args.find(isProduct);
  if (scheduleAt) console.error(`⏰ Hẹn giờ đăng: ${fmtVN(scheduleAt)}`);
  if (!dir) {
    const root = path.join(__dirname, 'results');
    const latest = fs.existsSync(root) && fs.readdirSync(root).filter((d) => d.startsWith('result_')).sort().pop();
    if (!latest) {
      console.log('Không có thư mục kết quả nào trong results/');
      process.exit(1);
    }
    dir = path.join(root, latest);
  }
  console.error(`📁 Dùng kết quả: ${dir}`);
  const { parseProductLink } = require('./product_link');
  (productArg ? parseProductLink(productArg) : Promise.resolve(null)).then((product) => {
    if (productArg && !product) console.error('⚠️ Không đọc được ID sản phẩm, đăng không gắn sản phẩm');
    return uploadToTikTok({ ...loadResultDir(dir), product, scheduleAt, onProgress: (m) => console.error(m) });
  }).then((res) => {
    console.log(JSON.stringify(res));
    process.exit(res.success ? 0 : 1);
  });
}
