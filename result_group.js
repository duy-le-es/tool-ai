// Group tổng hợp kết quả (CHAT_RESULT_ID): mỗi video thành phẩm gửi lần lượt
//   1) các ảnh người dùng đã gửi để làm video  2) content + hashtag  3) video để đăng
// Ảnh gửi lại bằng file_id, video chép lại tin bot vừa gửi ở group gốc (copyMessage) -> không tải file lên lần 2.

// Gom hashtag xuống cuối, bỏ dòng trống thừa
function formatPostText(text) {
  const src = String(text || '');
  const tags = [...new Set(src.match(/#[\p{L}\p{N}_]+/gu) || [])];
  const body = src.replace(/#[\p{L}\p{N}_]+/gu, '').replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return [body, tags.join(' ')].filter(Boolean).join('\n\n').slice(0, 4000);
}

const timeLabel = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

// Gửi ảnh gốc: 1 ảnh -> tin ảnh, nhiều ảnh -> album (Telegram cho tối đa 10 ảnh/album). Trả về các message_id.
async function sendPhotos(telegram, chatId, fileIds, caption) {
  const ids = [];
  for (let i = 0; i < fileIds.length; i += 10) {
    const chunk = fileIds.slice(i, i + 10);
    const cap = i === 0 ? { caption } : {};
    if (chunk.length === 1) {
      ids.push((await telegram.sendPhoto(chatId, chunk[0], cap)).message_id);
    } else {
      const msgs = await telegram.sendMediaGroup(chatId, chunk.map((media, k) => ({ type: 'photo', media, ...(k === 0 ? cap : {}) })));
      ids.push(...msgs.map((m) => m.message_id));
    }
  }
  return ids;
}

// Trả về hàm publish(post, { label, photos, messages, text, replace }).
//   post:     object sống theo từng video, dùng để nhớ các tin đã gửi sang group kết quả
//   photos:   file_id các ảnh người dùng đã gửi để làm video
//   messages: tin video bot đã gửi ở group gốc
//   replace:  true = gửi bản mới xong thì xóa bản cũ của cùng video (VD bản 1080p thay bản thường)
// Không bao giờ ném lỗi: group kết quả hỏng thì flow chính vẫn chạy tiếp.
function createResultPublisher(telegram, resultChatId) {
  async function send(post, { label, photos = [], messages, text = '', replace = true }) {
    const videos = (messages || []).filter((m) => m?.message_id && m?.chat?.id);
    if (!resultChatId || !videos.length) return false;
    const sent = [];
    try {
      const caption = `${label} • ${timeLabel()}`;
      try {
        sent.push(...await sendPhotos(telegram, resultChatId, photos.filter(Boolean), caption));
      } catch (e) {
        // Lỗi ảnh thì vẫn gửi content + video
        console.error('⚠️ Gửi ảnh gốc sang group kết quả lỗi:', e.message);
      }
      const body = formatPostText(text);
      if (body) {
        const msg = await telegram.sendMessage(resultChatId, body, { link_preview_options: { is_disabled: true } });
        sent.push(msg.message_id);
      }
      for (const m of videos) {
        const copy = await telegram.copyMessage(resultChatId, m.chat.id, m.message_id, { caption });
        sent.push(copy.message_id);
      }
    } catch (e) {
      const moved = e?.response?.parameters?.migrate_to_chat_id;
      const reason = moved ? `group đã đổi ID, sửa CHAT_RESULT_ID=${moved} trong .env` : e.message;
      console.error('⚠️ Gửi sang group kết quả lỗi:', reason);
      await telegram.sendMessage(videos[0].chat.id, `⚠️ Không gửi được sang group kết quả: ${String(reason).slice(0, 300)}`).catch(() => {});
      post.resultMsgIds = [...(post.resultMsgIds || []), ...sent];
      return false;
    }
    const old = post.resultMsgIds || [];
    if (replace) {
      for (const id of old) await telegram.deleteMessage(resultChatId, id).catch(() => {});
      post.resultMsgIds = sent;
    } else {
      post.resultMsgIds = [...old, ...sent];
    }
    return true;
  }

  // Gửi lần lượt từng bộ, để 2 video xong cùng lúc không xen kẽ ảnh / content của nhau
  let tail = Promise.resolve();
  return function publish(post, options) {
    const run = tail.then(() => send(post, options));
    tail = run.catch(() => {});
    return run;
  };
}

module.exports = { createResultPublisher, formatPostText };
