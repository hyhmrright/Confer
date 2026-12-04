import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

// Mock the HTTP layer so store logic is tested without a real backend.
const get = mock(async (_path: string) => ({}) as unknown);
const post = mock(async (_path: string, _body: unknown) => ({}) as unknown);
const del = mock(async (_path: string) => ({}) as unknown);
mock.module('../lib/api.js', () => ({
  api: { get, post, delete: del },
  getToken: mock(() => null),
  setToken: mock(() => {}),
  setRefreshToken: mock(() => {}),
  setOnAuthExpired: mock(() => {}),
  refreshSession: mock(async () => false),
  setOnTokenRefreshed: mock(() => {}),
}));

const { useChatStore } = await import('./chat.js');
const { setGatewayUrl } = await import('../lib/gateway.js');
const { useAuthStore } = await import('./auth.js');
const { clearMessageCache } = await import('../lib/message-cache.js');

const initial = useChatStore.getState();
const initialAuth = useAuthStore.getState();

const baseState = {
  conversations: [],
  activeConversationId: null,
  messages: [],
  messagesLoading: false,
  streaming: false,
  streamContent: '',
  streamCitations: [],
  agentStatus: null,
  peerTurn: null,
  showArchived: false,
  activeConversationName: undefined,
};

beforeEach(async () => {
  // Other test files share these stores. An authenticated user adds an async
  // cache read before HTTP, so inherited auth changes which request consumes
  // a one-shot mock and can deadlock the deferred-response tests below.
  useAuthStore.setState({ user: null });
  await clearMessageCache();
  get.mockReset();
  post.mockReset();
  del.mockReset();
  useChatStore.setState(baseState);
});

afterEach(async () => {
  useAuthStore.setState(initialAuth, true);
  useChatStore.setState(initial, true);
  await clearMessageCache();
});

const makeMessage = (over: Partial<Record<string, unknown>> = {}) => ({
  id: 'm1',
  conversation_id: 'c1',
  sender_type: 'user',
  sender_id: 'u1',
  content: 'hi',
  content_type: 'text',
  created_at: '2026-01-01T00:00:00.000Z',
  ...over,
});

describe('chat store', () => {
  test('loadConversations stores the fetched list', async () => {
    const conversations = [
      { id: 'c1', type: 'direct_user_agent', created_at: 'a', updated_at: 'b' },
    ];
    get.mockResolvedValueOnce({ conversations });

    await useChatStore.getState().loadConversations();

    expect(get).toHaveBeenCalledWith('/conversations');
    expect(useChatStore.getState().conversations).toEqual(conversations as never);
  });

  test('an old account list cannot replace the new account list', async () => {
    const pending = Promise.withResolvers<unknown>();
    get.mockReturnValueOnce(pending.promise);
    const first = useChatStore.getState().loadConversations();
    useAuthStore.setState({ user: { id: 'b', username: 'b', did: 'did:web:b' } });
    get.mockResolvedValueOnce({ conversations: [{ id: 'new' }] });
    await useChatStore.getState().loadConversations();
    pending.resolve({ conversations: [{ id: 'old' }] });
    await first;
    expect(useChatStore.getState().conversations.map((c) => c.id)).toEqual(['new']);
  });

  test.each([true, false])(
    'EOF reconciles only a persisted reply (persisted=%s)',
    async (persisted) => {
      const original = globalThis.fetch;
      globalThis.fetch = mock(
        async () => new Response('data: {"text":"partial"}\n\n'),
      ) as unknown as typeof fetch;
      try {
        useChatStore.setState({ activeConversationId: 'c1' });
        post.mockResolvedValueOnce({ id: 'u1', stream_url: '/stream' });
        get.mockResolvedValueOnce({
          messages: persisted
            ? [makeMessage({ id: 'confirmed', in_reply_to: 'u1', content: 'complete' })]
            : [],
        });
        await useChatStore.getState().sendMessage('question');
        const state = useChatStore.getState();
        expect(state.streaming).toBe(false);
        expect(state.messages.map((msg) => msg.content)).toEqual(
          persisted ? ['question', 'complete'] : ['question'],
        );
      } finally {
        globalThis.fetch = original;
      }
    },
  );

  test('selectConversation loads messages and resets stream state', async () => {
    const messages = [makeMessage()];
    get.mockResolvedValueOnce({ messages });

    await useChatStore.getState().selectConversation('c1');

    expect(get).toHaveBeenCalledWith('/conversations/c1/messages?limit=100');
    const state = useChatStore.getState();
    expect(state.activeConversationId).toBe('c1');
    expect(state.messages).toEqual(messages as never);
    expect(state.messagesLoading).toBe(false);
    expect(state.streaming).toBe(false);
    // A short page means the whole thread is on screen; no "load earlier" offer.
    expect(state.hasOlderMessages).toBe(false);
  });

  test('loadOlderMessages walks backwards from the oldest message on screen', async () => {
    // A full page on open is the signal that there is history behind it.
    get.mockResolvedValueOnce({
      messages: Array.from({ length: 100 }, (_, i) => makeMessage({ id: `m${i + 50}` })),
    });
    await useChatStore.getState().selectConversation('c1');
    expect(useChatStore.getState().hasOlderMessages).toBe(true);

    get.mockResolvedValueOnce({ messages: [makeMessage({ id: 'm1' })] });
    await useChatStore.getState().loadOlderMessages();

    expect(get).toHaveBeenLastCalledWith('/conversations/c1/messages?limit=50&before=m50');
    const state = useChatStore.getState();
    expect(state.messages[0]?.id).toBe('m1');
    expect(state.messages).toHaveLength(101);
    expect(state.loadingOlder).toBe(false);
    // The short page means we have reached the beginning of the thread.
    expect(state.hasOlderMessages).toBe(false);
  });

  test('loadOlderMessages discards a page that arrives after the user switched threads', async () => {
    get.mockResolvedValueOnce({
      messages: Array.from({ length: 100 }, (_, i) => makeMessage({ id: `m${i + 50}` })),
    });
    await useChatStore.getState().selectConversation('c1');

    // The older page resolves only after the active conversation has moved on.
    get.mockImplementationOnce(async () => {
      useChatStore.setState({ activeConversationId: 'c2', messages: [] });
      return { messages: [makeMessage({ id: 'm1' })] };
    });
    await useChatStore.getState().loadOlderMessages();

    expect(useChatStore.getState().messages).toEqual([]);
  });

  test('a late initial page cannot overwrite a newer visit to the same conversation', async () => {
    const late = Promise.withResolvers<unknown>();
    get.mockReturnValueOnce(late.promise);
    const first = useChatStore.getState().selectConversation('c1');
    get.mockResolvedValueOnce({ messages: [makeMessage({ id: 'b', conversation_id: 'c2' })] });
    await useChatStore.getState().selectConversation('c2');
    get.mockResolvedValueOnce({ messages: [makeMessage({ id: 'fresh' })] });
    await useChatStore.getState().selectConversation('c1');
    late.resolve({ messages: [makeMessage({ id: 'stale' })] });
    await first;
    expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(['fresh']);
  });

  test('an old failed page cannot clear the new conversation loading indicator', async () => {
    const old = Promise.withResolvers<unknown>();
    const current = Promise.withResolvers<unknown>();
    get.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const first = useChatStore.getState().selectConversation('c1');
    const second = useChatStore.getState().selectConversation('c2');
    old.reject(new Error('offline'));
    await first;
    expect(useChatStore.getState().messagesLoading).toBe(true);
    current.resolve({ messages: [] });
    await second;
  });

  test.each([false, true])(
    'an older page from a previous visit cannot change history (failure=%s)',
    async (fails) => {
      get.mockResolvedValueOnce({
        messages: Array.from({ length: 100 }, (_, i) => makeMessage({ id: `m${i + 50}` })),
      });
      await useChatStore.getState().selectConversation('c1');
      const old = Promise.withResolvers<unknown>();
      get.mockReturnValueOnce(old.promise);
      const pending = useChatStore.getState().loadOlderMessages();
      get.mockResolvedValueOnce({ messages: [] });
      await useChatStore.getState().selectConversation('c2');
      get.mockResolvedValueOnce({ messages: [makeMessage({ id: 'fresh' })] });
      await useChatStore.getState().selectConversation('c1');
      useChatStore.setState({ loadingOlder: true });
      if (fails) old.reject(new Error('offline'));
      else old.resolve({ messages: [makeMessage({ id: 'stale' })] });
      await pending;
      expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(['fresh']);
      expect(useChatStore.getState().loadingOlder).toBe(true);
    },
  );

  test.each(['reply', 'error', 'disconnect'])(
    'an old stream cannot modify a new visit (%s)',
    async (ending) => {
      const realFetch = globalThis.fetch;
      const response = Promise.withResolvers<Response>();
      globalThis.fetch = mock(() => response.promise) as unknown as typeof fetch;
      post.mockResolvedValue({ id: 'u1', stream_url: '/stream/c1/u1' });
      useChatStore.setState({ activeConversationId: 'c1' });
      try {
        const sending = useChatStore.getState().sendMessage('hello');
        await Promise.resolve();
        get.mockResolvedValueOnce({ messages: [] });
        await useChatStore.getState().selectConversation('c2');
        get.mockResolvedValueOnce({ messages: [makeMessage({ id: 'fresh' })] });
        await useChatStore.getState().selectConversation('c1');
        useChatStore.setState({
          streaming: true,
          streamContent: 'new reply',
          agentStatus: 'new status',
        });
        if (ending === 'disconnect') response.reject(new Error('offline'));
        else
          response.resolve(
            new Response(
              ending === 'error'
                ? 'data: {"message":"agent_error"}\n\n'
                : 'data: {"text":"old reply"}\n\ndata: {"message_id":"old"}\n\n',
            ),
          );
        await sending;
        const state = useChatStore.getState();
        expect(state.messages.map((m) => m.id)).toEqual(['fresh']);
        expect(state.streaming).toBe(true);
        expect(state.streamContent).toBe('new reply');
        expect(state.agentStatus).toBe('new status');
      } finally {
        globalThis.fetch = realFetch;
      }
    },
  );

  test('a delayed send still starts its original turn without adding bubbles to another thread', async () => {
    const realFetch = globalThis.fetch;
    const sent = Promise.withResolvers<unknown>();
    globalThis.fetch = mock(
      async () => new Response('data: {"message_id":"a1"}\n\n'),
    ) as unknown as typeof fetch;
    post.mockReturnValueOnce(sent.promise);
    useChatStore.setState({ activeConversationId: 'c1' });
    try {
      const sending = useChatStore.getState().sendMessage('hello');
      get.mockResolvedValueOnce({ messages: [makeMessage({ id: 'b', conversation_id: 'c2' })] });
      await useChatStore.getState().selectConversation('c2');
      sent.resolve({ id: 'u1', stream_url: '/stream/c1/u1' });
      await sending;
      expect(globalThis.fetch).toHaveBeenCalled();
      expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(['b']);
      expect(useChatStore.getState().streaming).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('selectConversation maps citations_json into citations', async () => {
    const messages = [
      makeMessage({
        sender_type: 'own_agent',
        citations_json: [{ doc_name: 'Doc', kb_name: 'KB', excerpt: 'passage text' }],
      }),
    ];
    get.mockResolvedValueOnce({ messages });

    await useChatStore.getState().selectConversation('c1');

    const [msg] = useChatStore.getState().messages;
    expect(msg.citations).toEqual([{ source: 'Doc（KB）', passage: 'passage text' }] as never);
  });

  test('selectConversation stops loading when fetch fails', async () => {
    get.mockRejectedValueOnce(new Error('boom'));

    await useChatStore.getState().selectConversation('c1');

    const state = useChatStore.getState();
    expect(state.activeConversationId).toBe('c1');
    expect(state.messagesLoading).toBe(false);
    expect(state.messages).toEqual([]);
  });

  test('createConversation posts and prepends the new conversation', async () => {
    const conversation = { id: 'c2', type: 'direct_user_agent', created_at: 'a', updated_at: 'b' };
    useChatStore.setState({
      conversations: [
        { id: 'c1', type: 'direct_user_agent', created_at: 'a', updated_at: 'b' },
      ] as never,
    });
    post.mockResolvedValueOnce({ conversation });

    const id = await useChatStore.getState().createConversation('My Chat');

    // `peer_id` used to ride along here, and this test asserted it did — so the
    // suite was holding in place a field `POST /conversations` has never read.
    // The endpoint has no peer on it; reaching one goes through consult.
    expect(post).toHaveBeenCalledWith('/conversations', {
      type: 'direct_user_agent',
      name: 'My Chat',
    });
    expect(id).toBe('c2');
    expect(useChatStore.getState().conversations.map((c) => c.id)).toEqual(['c2', 'c1']);
  });

  test('createConversation names an unnamed thread by its creation time', async () => {
    const conversation = { id: 'c2', type: 'direct_user_agent', created_at: 'a', updated_at: 'b' };
    post.mockResolvedValueOnce({ conversation });

    await useChatStore.getState().createConversation();

    const [, body] = post.mock.calls[0] as [string, { type: string; name: string }];
    expect(body.type).toBe('direct_user_agent');
    expect(body.name).toBeTruthy();
  });

  test('deleteConversation removes it and clears active selection + messages', async () => {
    useChatStore.setState({
      conversations: [
        { id: 'c1', type: 'direct_user_agent', created_at: 'a', updated_at: 'b' },
        { id: 'c2', type: 'direct_user_agent', created_at: 'a', updated_at: 'b' },
      ] as never,
      activeConversationId: 'c1',
      messages: [makeMessage()] as never,
    });

    await useChatStore.getState().deleteConversation('c1');

    expect(del).toHaveBeenCalledWith('/conversations/c1');
    const state = useChatStore.getState();
    expect(state.conversations.map((c) => c.id)).toEqual(['c2']);
    expect(state.activeConversationId).toBe('c2');
    expect(state.messages).toEqual([]);
  });

  test('deleteConversation keeps active selection when a different one is removed', async () => {
    useChatStore.setState({
      conversations: [
        { id: 'c1', type: 'direct_user_agent', created_at: 'a', updated_at: 'b' },
        { id: 'c2', type: 'direct_user_agent', created_at: 'a', updated_at: 'b' },
      ] as never,
      activeConversationId: 'c1',
      messages: [makeMessage()] as never,
    });

    await useChatStore.getState().deleteConversation('c2');

    const state = useChatStore.getState();
    expect(state.conversations.map((c) => c.id)).toEqual(['c1']);
    expect(state.activeConversationId).toBe('c1');
    expect(state.messages).toHaveLength(1);
  });

  test('addMessage appends a message for the active conversation', () => {
    useChatStore.setState({ activeConversationId: 'c1' });

    useChatStore.getState().addMessage(makeMessage() as never);

    expect(useChatStore.getState().messages.map((m) => m.id)).toEqual(['m1']);
  });

  test('addMessage ignores messages for other conversations', () => {
    useChatStore.setState({ activeConversationId: 'c1' });

    useChatStore.getState().addMessage(makeMessage({ conversation_id: 'other' }) as never);

    expect(useChatStore.getState().messages).toEqual([]);
  });

  test('addMessage deduplicates by id', () => {
    useChatStore.setState({ activeConversationId: 'c1', messages: [makeMessage()] as never });

    useChatStore.getState().addMessage(makeMessage({ content: 'changed' }) as never);

    const { messages } = useChatStore.getState();
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe('hi');
  });

  // The `idle` status is lost if the socket drops mid-turn; the reply itself
  // still ends the turn, even in a thread the owner is not looking at.
  test('an agent reply ends that thread’s peer turn, and only that one', () => {
    useChatStore.setState({
      activeConversationId: 'c1',
      peerTurn: { conversation_id: 'other', state: 'thinking' },
    });

    useChatStore.getState().addMessage(makeMessage({ sender_type: 'peer_agent' }) as never);
    expect(useChatStore.getState().peerTurn).not.toBeNull();

    useChatStore
      .getState()
      .addMessage(
        makeMessage({ id: 'm2', conversation_id: 'other', sender_type: 'own_agent' }) as never,
      );
    expect(useChatStore.getState().peerTurn).toBeNull();
  });

  test('sendMessage is a no-op when there is no active conversation', async () => {
    useChatStore.setState({ activeConversationId: null });
    await useChatStore.getState().sendMessage('hello');
    expect(post).not.toHaveBeenCalled();
    expect(useChatStore.getState().messages).toEqual([]);
  });

  // Regression: the gateway broadcasts `message.new` over the WebSocket before
  // it writes the stream's `done` event, so by the time the reply is finalized
  // it is normally already in `messages`. finalizeAgent appended regardless,
  // which rendered every single answer twice until the user reloaded.
  test('sendMessage does not re-append a reply the WebSocket already delivered', async () => {
    const sse = 'event: token\ndata: {"text":"hi"}\n\nevent: done\ndata: {"message_id":"a1"}\n\n';
    const realFetch = globalThis.fetch;
    globalThis.fetch = mock(
      async () => new Response(sse, { status: 200 }),
    ) as unknown as typeof fetch;
    post.mockResolvedValue({ id: 'u1', stream_url: '/stream/c1/u1' });

    // The agent reply has already landed over the WebSocket.
    useChatStore.setState({
      activeConversationId: 'c1',
      messages: [makeMessage({ id: 'a1', sender_type: 'own_agent', content: 'hi' })] as never,
    });

    try {
      await useChatStore.getState().sendMessage('hello');
    } finally {
      globalThis.fetch = realFetch;
    }

    const { messages, streaming } = useChatStore.getState();
    expect(messages.filter((m) => m.id === 'a1')).toHaveLength(1);
    expect(streaming).toBe(false);
  });

  // `stream_url` arrives as a path — the gateway has no idea which address this
  // client reached it on. Left relative it resolves to the app bundle in a
  // desktop build, so the turn would stream the app's own index.html.
  test('sendMessage streams from the configured instance, not the app bundle', async () => {
    const realFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = mock(async (url: string) => {
      seen.push(String(url));
      return new Response('event: done\ndata: {"message_id":"a1"}\n\n', { status: 200 });
    }) as unknown as typeof fetch;
    post.mockResolvedValue({ id: 'u1', stream_url: '/api/v1/stream/c1/u1' });
    useChatStore.setState({ activeConversationId: 'c1', messages: [] });

    try {
      setGatewayUrl('https://confer.example.com');
      await useChatStore.getState().sendMessage('hello');
      expect(seen).toEqual(['https://confer.example.com/api/v1/stream/c1/u1']);

      // And unset — the web build — it stays exactly as relative as it was.
      seen.length = 0;
      setGatewayUrl('');
      await useChatStore.getState().sendMessage('hello');
      expect(seen).toEqual(['/api/v1/stream/c1/u1']);
    } finally {
      globalThis.fetch = realFetch;
      setGatewayUrl('');
    }
  });

  // Send one message against a stream that answers with a single error event,
  // and hand back the state the reader settled on.
  async function sendAgainstStreamError(message: string) {
    const sse = `event: error\ndata: ${JSON.stringify({ message })}\n\n`;
    const realFetch = globalThis.fetch;
    globalThis.fetch = mock(
      async () => new Response(sse, { status: 200 }),
    ) as unknown as typeof fetch;
    post.mockResolvedValue({ id: 'u1', stream_url: '/stream/c1/u1' });
    useChatStore.setState({ activeConversationId: 'c1', messages: [] });

    try {
      await useChatStore.getState().sendMessage('hello');
    } finally {
      globalThis.fetch = realFetch;
    }
    return useChatStore.getState();
  }

  // The reader ignores `event:` lines and keys off the payload, so an error
  // event used to fall through to the tail finalize — committing an empty reply
  // under a random id. A blank bubble presented as the agent's answer is worse
  // than no bubble, and the gateway now sends this whenever a second request
  // arrives for a turn already being generated.
  test.each([
    // Not a failure: another tab is producing this very answer and it arrives
    // over the WebSocket, so the reader should go quiet rather than complain.
    ['already_generating', false],
    // A misconfiguration names its own fix rather than "try again": the reader
    // has not chosen a model, and retrying will fail exactly the same way.
    ['no_model_configured', true],
    ['no_key_for_provider', true],
    ['agent_error', true],
  ])('sendMessage commits nothing when the stream reports %s', async (message, notifies) => {
    const state = await sendAgainstStreamError(message);

    // Only the message the user sent; no agent turn was produced.
    expect(state.messages.map((m) => m.sender_type)).toEqual(['user']);
    expect(state.streaming).toBe(false);
    expect(state.agentStatus !== null).toBe(notifies);
    // Whatever is shown is the client's own translated copy, never the
    // gateway's wording — it has no locale to write in.
    expect(state.agentStatus).not.toBe(message);
  });

  // "That turn did not finish, try again" is wrong advice for an agent with no
  // model: retrying fails identically. The code has to survive the trip as a
  // code, not be flattened into one generic apology.
  test('a missing model is worded differently from a failed turn', async () => {
    const noModel = (await sendAgainstStreamError('no_model_configured')).agentStatus;
    const noKey = (await sendAgainstStreamError('no_key_for_provider')).agentStatus;
    const generic = (await sendAgainstStreamError('agent_error')).agentStatus;

    expect(noModel).not.toBe(generic);
    expect(noKey).not.toBe(generic);
    expect(noModel).not.toBe(noKey);
  });
});

describe('persistent conversation snapshots', () => {
  test('a newer selection supersedes a view still reading its cache', async () => {
    useAuthStore.setState({
      user: { id: 'cache-user', username: 'cache-user', did: 'did:web:example' },
    });
    get.mockResolvedValueOnce({ messages: [makeMessage({ conversation_id: 'c2' })] });

    const first = useChatStore.getState().selectConversation('c1');
    const second = useChatStore.getState().selectConversation('c2');
    await Promise.all([first, second]);

    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('/conversations/c2/messages?limit=100');
    expect(useChatStore.getState().activeConversationId).toBe('c2');
    expect(useChatStore.getState().messages[0].conversation_id).toBe('c2');
  });

  test('shows cached history while refreshing and preserves it if offline', async () => {
    const { useAuthStore } = await import('./auth.js');
    const { messageCacheKey, writeMessageCache, clearMessageCache } = await import(
      '../lib/message-cache.js'
    );
    const previousUser = useAuthStore.getState().user;
    useAuthStore.setState({
      user: { id: 'cache-user', username: 'cache-user', did: 'did:web:example' },
    });
    try {
      const cached = makeMessage({ content: 'cached answer' });
      await writeMessageCache(messageCacheKey(location.origin, 'cache-user', 'c1'), [cached]);
      const pending = Promise.withResolvers<never>();
      get.mockImplementationOnce(() => pending.promise);
      const loading = useChatStore.getState().selectConversation('c1');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(useChatStore.getState().messages[0].content).toBe('cached answer');
      expect(useChatStore.getState().messagesLoading).toBe(true);
      pending.reject(new Error('offline'));
      await loading;
      expect(useChatStore.getState().messages[0].content).toBe('cached answer');
      expect(useChatStore.getState().messagesLoading).toBe(false);
    } finally {
      useAuthStore.setState({ user: previousUser });
      await clearMessageCache();
    }
  });

  test('server history replaces cached snapshots; logout rejects the old page', async () => {
    const { useAuthStore } = await import('./auth.js');
    const { clearMessageCache } = await import('../lib/message-cache.js');
    const previousUser = useAuthStore.getState().user;
    useAuthStore.setState({
      user: { id: 'cache-user', username: 'cache-user', did: 'did:web:example' },
    });
    try {
      get.mockResolvedValueOnce({ messages: [makeMessage({ content: 'authoritative' })] });
      await useChatStore.getState().selectConversation('c1');
      const pending = Promise.withResolvers<{ messages: ReturnType<typeof makeMessage>[] }>();
      get.mockImplementationOnce(() => pending.promise);
      const loading = useChatStore.getState().selectConversation('c1');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(useChatStore.getState().messages[0].content).toBe('authoritative');
      useAuthStore.getState().logout();
      pending.resolve({ messages: [makeMessage({ content: 'private late response' })] });
      await loading;
      expect(useChatStore.getState().messages).toEqual([]);
      expect(useChatStore.getState().activeConversationId).toBeNull();
    } finally {
      useAuthStore.setState({ user: previousUser });
      await clearMessageCache();
    }
  });
});
