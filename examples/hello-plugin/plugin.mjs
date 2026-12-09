// A complete plugin speaking SXP v1 (PROTOCOL.md): it counts the customers created, greets from an action on a
// customer and shows a card there. The item that offers it is items/examples.hello (hosting "self").
import { createHandler, suiteApi } from '../../sdk/sxp.mjs';

/** Installations in memory (a real plugin keeps them in a database, the secret and token encrypted). */
export function memoryStore() {
  const map = new Map();
  return { get: (id) => map.get(id), save: (id, v) => void map.set(id, v), remove: (id) => void map.delete(id), map };
}

const TEXTS = {
  en: { greeting: 'Hello {name}, greetings from the hello plugin.', title: 'Hello plugin', created: 'Customers created since install', customer: 'This customer' },
  de: { greeting: 'Hallo {name}, Grüße vom Hallo-Plugin.', title: 'Hallo-Plugin', created: 'Seit der Installation angelegte Kunden', customer: 'Dieser Kunde' },
};
const textsOf = (lang) => TEXTS[lang] ?? TEXTS.en;

export function helloPlugin({ store = memoryStore(), fetchFn = fetch, now } = {}) {
  const counts = new Map();
  const handler = createHandler({
    store,
    now,
    onInstall: async (msg) => {
      counts.set(msg.installation, 0);
      if (msg.data.settings?.verify === true) {
        // proves that the suite at apiBase issued the token (PROTOCOL.md §4.1)
        const me = await suiteApi(await store.get(msg.installation), 'GET', '/api/sxp/v1/installation', undefined, fetchFn);
        if (me.installation !== msg.installation) throw new Error('the token belongs to another installation');
      }
    },
    onUninstall: (msg) => void counts.delete(msg.installation),
    onEvent: (msg) => {
      if (msg.data.event === 'customer.created') counts.set(msg.installation, (counts.get(msg.installation) ?? 0) + 1);
    },
    onAction: (msg) => {
      if (msg.data.action !== 'greet') return { message: 'Unknown action', tone: 'bad' };
      return { message: textsOf(msg.data.user?.lang).greeting.replace('{name}', msg.data.user?.name ?? ''), tone: 'good' };
    },
    onCard: (msg) => {
      const t = textsOf(msg.data.user?.lang);
      return {
        ttl: 30,
        blocks: [
          { type: 'heading', text: t.title },
          { type: 'facts', items: [{ label: t.created, value: String(counts.get(msg.installation) ?? 0) }, { label: t.customer, value: String(msg.data.entity?.id ?? '') }] },
          { type: 'button', text: 'Greet', action: 'greet' },
        ],
      };
    },
  });
  return { handler, store, counts };
}
