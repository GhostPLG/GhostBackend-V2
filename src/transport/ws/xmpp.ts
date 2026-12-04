import { WebSocket } from "ws";

/**
 * Stub XMPP-over-WebSocket para o cliente Fortnite (6.31).
 *
 * O cliente usa XMPP (subprotocolo "xmpp") para presença e party. Sem um
 * stream XMPP vivo, a party system (FOnlinePartySystemMcp) marca o jogador
 * como desconectado e dispara ForceLogout ("unexpectedly disconnected from
 * the servers") ao sair da partida — crash/retorno à title screen.
 *
 * Implementação mínima espelhada da estrutura/mcp.js do LawinServer
 * (structure/xmpp.js), em TypeScript puro, sem dependências novas:
 * parsing e geração de XML manuais (os stubs só precisam dos switches
 * open/auth/iq/message/presence).
 *
 * Cada cliente conectado fica aqui em memória; presenças são distribuídas
 * por instância. Single-process Express: suficiente para este backend.
 */

interface XmppClient {
  ws: WebSocket;
  accountId: string;
  resource: string;
  jid: string; // full jid: accountId@prod.ol.epicgames.com/resource
  bareJid: string; // accountId@prod.ol.epicgames.com
  away: boolean;
  status: string;
}

const clients: XmppClient[] = [];

// ---------------------------------------------------------------- XML estático

const openResponse = (id: string): string =>
  `<open xmlns="urn:ietf:params:xml:ns:xmpp-framing" from="prod.ol.epicgames.com" id="${id}" version="1.0" xml:lang="en"/>`;

const featuresPreAuth =
  `<stream:features xmlns:stream="http://etherx.jabber.org/streams">` +
  `<mechanisms xmlns="urn:ietf:params:xml:ns:xmpp-sasl"><mechanism>PLAIN</mechanism></mechanisms>` +
  `<ver xmlns="urn:xmpp:features:rosterver"/>` +
  `<starttls xmlns="urn:ietf:params:xml:ns:xmpp-tls"/>` +
  `<compression xmlns="http://jabber.org/features/compress"><method>zlib</method></compression>` +
  `<auth xmlns="http://jabber.org/features/iq-auth"/>` +
  `</stream:features>`;

const featuresPostAuth =
  `<stream:features xmlns:stream="http://etherx.jabber.org/streams">` +
  `<ver xmlns="urn:xmpp:features:rosterver"/>` +
  `<starttls xmlns="urn:ietf:params:xml:ns:xmpp-tls"/>` +
  `<bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"/>` +
  `<compression xmlns="http://jabber.org/features/compress"><method>zlib</method></compression>` +
  `<session xmlns="urn:ietf:params:xml:ns:xmpp-session"/>` +
  `</stream:features>`;

// ---------------------------------------------------------------- parse mínimo

const rootName = (msg: string): string =>
  /^<\s*/.test(msg) ? msg.slice(msg.indexOf("<") + 1).split(/[\s/>]/)[0] : "";

const attr = (msg: string, name: string): string | undefined => {
  const m = new RegExp(`${name}\\s*=\\s*"([^"]*)"`).exec(msg);
  return m ? m[1] : undefined;
};

const elementContent = (msg: string, name: string): string | undefined => {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(msg);
  return m ? m[1] : undefined;
};

const safeJson = (str: string): boolean => {
  try {
    JSON.parse(str);
    return true;
  } catch {
    return false;
  }
};

const closeClient = (ws: WebSocket): void => {
  try {
    ws.send(`<close xmlns="urn:ietf:params:xml:ns:xmpp-framing"/>`);
  } catch {
    /* socket já pode ter caído */
  }
  ws.close();
};

// ---------------------------------------------------------------- presença

const presenceXml = (
  from: string,
  to: string,
  away: boolean,
  status: string,
  offline: boolean
): string => {
  const type = offline ? "unavailable" : "available";
  const show = away ? `<show>away</show>` : "";
  return `<presence to="${to}" xmlns="jabber:client" from="${from}" type="${type}">${show}<status>${status}</status></presence>`;
};

const broadcastPresence = (client: XmppClient, offline: boolean): void => {
  for (const other of clients) {
    try {
      other.ws.send(
        presenceXml(client.bareJid, other.jid, client.away, client.status, offline)
      );
    } catch {
      /* ignora erros de envio */
    }
  }
};

const sendRosterPresence = (client: XmppClient): void => {
  for (const other of clients) {
    if (other.ws === client.ws) continue;
    try {
      client.ws.send(
        presenceXml(other.bareJid, client.jid, false, other.status, false)
      );
    } catch {
      /* ignora erros de envio */
    }
  }
};

const removeClient = (client: XmppClient): void => {
  const idx = clients.indexOf(client);
  if (idx === -1) return;
  clients.splice(idx, 1);
  broadcastPresence(client, true);
  console.log(`[xmpp] logout | account=${client.accountId} | total=${clients.length}`);
};

// ---------------------------------------------------------------- handler

export const handleXmppConnection = (ws: WebSocket, hintAccountId?: string): void => {
  const streamId = Math.random().toString(16).slice(2).toUpperCase();

  let accountId = "";
  let resource = "";
  let jid = "";
  let bareJid = "";
  let authenticated = false;
  let away = false;
  let status = "{}";
  let registered: XmppClient | undefined;

  ws.on("error", () => {
    /* conexão pode cair sem aviso; remove silenciosamente */
  });

  const tryRegister = (): void => {
    if (registered || !authenticated || !accountId || !jid) return;
    if (clients.some((c) => c.accountId === accountId && c.resource === resource)) {
      // mesmo resource já ligado — fecha o duplicado
      closeClient(ws);
      return;
    }
    registered = {
      ws,
      accountId,
      resource,
      jid,
      bareJid,
      away,
      status,
    };
    clients.push(registered);
    console.log(`[xmpp] login | account=${accountId} | total=${clients.length}`);
  };

  ws.on("close", () => {
    if (registered) removeClient(registered);
  });

  ws.on("message", (raw) => {
    const msg = typeof raw === "string" ? raw : raw.toString();
    const root = rootName(msg);

    switch (root) {
      case "open": {
        try {
          ws.send(openResponse(streamId));
          ws.send(authenticated ? featuresPostAuth : featuresPreAuth);
        } catch {
          /* ignora */
        }
        break;
      }

      case "auth": {
        const content = elementContent(msg, "auth");
        if (!content) return closeClient(ws);
        let decoded: string;
        try {
          decoded = Buffer.from(content, "base64").toString("utf8");
        } catch {
          return closeClient(ws);
        }
        const parts = decoded.split("\u0000");
        if (parts.length !== 3 || !parts[1]) return closeClient(ws);
        accountId = hintAccountId && hintAccountId !== "unknown" ? hintAccountId : parts[1];
        resource = "V2:Fortnite:WIN";
        bareJid = `${accountId}@prod.ol.epicgames.com`;
        jid = `${bareJid}/${resource}`;
        authenticated = true;
        try {
          ws.send(`<success xmlns="urn:ietf:params:xml:ns:xmpp-sasl"/>`);
        } catch {
          /* ignora */
        }
        console.log(`[xmpp] auth ok | account=${accountId}`);
        break;
      }

      case "iq": {
        const iqId = attr(msg, "id") ?? "";
        if (!registered) {
          // bind/session só têm sentido depois do registro
          tryRegister();
        }
        if (iqId === "_xmpp_bind1" || iqId === "_xmpp_bind2") {
          const res = elementContent(msg, "resource");
          if (res) {
            resource = res;
            jid = `${bareJid}/${resource}`;
            if (registered) {
              registered.resource = res;
              registered.jid = jid;
            }
          }
          try {
            ws.send(
              `<iq to="${jid}" id="${iqId}" xmlns="jabber:client" type="result">` +
                `<bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"><jid>${jid}</jid></bind>` +
                `</iq>`
            );
          } catch {
            /* ignora */
          }
          tryRegister();
          break;
        }
        if (iqId === "_xmpp_session1") {
          try {
            ws.send(
              `<iq to="${jid}" from="prod.ol.epicgames.com" id="${iqId}" xmlns="jabber:client" type="result"/>`
            );
          } catch {
            /* ignora */
          }
          if (registered) sendRosterPresence(registered);
          break;
        }
        // iq genérico (reset, ping, etc): responde result simples
        try {
          ws.send(
            `<iq to="${jid}" from="prod.ol.epicgames.com" id="${iqId}" xmlns="jabber:client" type="result"/>`
          );
        } catch {
          /* ignora */
        }
        break;
      }

      case "message": {
        if (!registered) return closeClient(ws);
        const body = elementContent(msg, "body");
        if (!body) break;
        const type = attr(msg, "type");
        const to = attr(msg, "to") ?? "";
        const msgId = attr(msg, "id") ?? "";

        if (type === "chat" && to) {
          const receiver = clients.find((c) => c.bareJid === to || c.jid === to);
          const skipSelf = receiver && receiver.ws === ws;
          if (receiver && !skipSelf) {
            try {
              receiver.ws.send(
                `<message to="${receiver.jid}" from="${registered.jid}" xmlns="jabber:client" type="chat"><body>${body}</body></message>`
              );
            } catch {
              /* ignora */
            }
          }
          break;
        }

        if (safeJson(body)) {
          let objectType = "";
          try {
            objectType = String((JSON.parse(body) as Record<string, unknown>).type ?? "");
          } catch {
            objectType = "";
          }
          if (objectType.toLowerCase() === "com.epicgames.party.invitation" && to) {
            const receiver = clients.find((c) => c.bareJid === to || c.jid === to);
            if (receiver && receiver.ws !== ws) {
              try {
                receiver.ws.send(
                  `<message from="${registered.jid}" id="${msgId}" to="${receiver.jid}" xmlns="jabber:client"><body>${body}</body></message>`
                );
              } catch {
                /* ignora */
              }
            }
          } else {
            // payload de party/genérico: echo de ack para o próprio remetente
            try {
              ws.send(
                `<message from="${registered.jid}" id="${msgId}" to="${registered.jid}" xmlns="jabber:client"><body>${body}</body></message>`
              );
            } catch {
              /* ignora */
            }
          }
        }
        break;
      }

      case "presence": {
        if (!registered) return closeClient(ws);
        const newStatus = elementContent(msg, "status");
        if (newStatus === undefined || !safeJson(newStatus)) break;
        status = newStatus;
        away = /<show/.test(msg);
        registered.status = status;
        registered.away = away;
        broadcastPresence(registered, false);
        break;
      }
    }
  });
};

export const getXmppClientCount = (): number => clients.length;
