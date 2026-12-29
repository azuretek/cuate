export default {
  id: 'chats',
  async handle({ res, url, json, config, paging, intParam, chatList, loadPreview, previews, mapLimit, allowedChats, principal }) {
    const limit = intParam(url, 'limit', 1, paging.chats.max, paging.chats.default);
    // A token confined to an allowlist (issue 552) lists only the conversations on it, wherever they sit in the list.
    const only = await allowedChats(principal);
    const list = only ? (await chatList(paging.chats.max)).filter((c) => only.has(String(c.id))).slice(0, limit) : await chatList(limit);
    const missing = list.slice(0, config.previews).filter((c) => !previews.has(String(c.id)));
    await mapLimit(missing, 4, (c) => loadPreview(c.id));
    json(res, 200, { chats: list.map((c) => ({ ...c, lastMessage: previews.get(String(c.id)) || null })) });
  },
};
