import {
  chunkItems,
  emptyLinkListingCounts,
  isSuiviaWebOrigin,
  LINK_LISTINGS_MAX_BATCH,
  mergeLinkListingCounts,
  userFacingApiError,
} from "@okauto/shared/src/extension";
import {
  isMarketplaceItemUrl,
  MARKETPLACE_SELLING_URL,
  PENDING_PUBLICATION_KEY,
  PENDING_RELIER_KEY,
  isMarketplaceCreateUrl,
  hasMatchingPublicationSessionIntent,
  recoverPendingPublicationClick,
  shouldBulkRelierOnTabUrl,
} from "../publication-tracking";

import { apiFetch, apiOrigin, getSettings, type Settings } from "../suivia-api";

const COMPOSER_KEY = "marketplaceComposer";
const PUBLICATION_TAB = "suiviaPublicationTab";

async function notifyListingSaved() {
  const tabs = await chrome.tabs.query({ url: ["https://suivia.ca/*", "https://*.suivia.ca/*", "http://localhost:3000/*"] });
  await Promise.allSettled(tabs.filter(t => t.id != null).map(t =>
    chrome.tabs.sendMessage(t.id!, { type: "SUIVIA_LISTINGS_CHANGED" })));
}

function withStoredSettings(run: (settings: Settings) => Promise<void>, sendResponse: SendResponse) {
  void getSettings().then(async (settings) => {
    if (!settings.apiKey) {
      sendResponse({
        success: false,
        error: "Connectez l'extension Suivia une seule fois dans ses Réglages avec votre clé personnelle (Suivia > Mon extension), puis réessayez.",
      });
      return;
    }
    apiOrigin(settings.apiUrl);
    await run(settings);
  }).catch(() => sendResponse({
    success: false,
    error: "Vérifiez l’adresse de Suivia et votre connexion dans les réglages de l’extension.",
  }));
}

type SendResponse = (response: unknown) => void;

function handleRuntimeMessage(
  message: { type?: string; [key: string]: unknown },
  sender: chrome.runtime.MessageSender,
  sendResponse: SendResponse,
): boolean {
  if (sender.id !== chrome.runtime.id) {
    sendResponse({ success: false, error: "Expéditeur non autorisé." });
    return false;
  }
  if (!isAllowedSenderOrigin(sender.origin, message?.type)) {
    sendResponse({ success: false, error: "Origine non autorisée." });
    return false;
  }

  if (message.type === "REGISTER_PUBLICATION_TAB") {
    if (sender.tab?.id == null || !isMarketplaceCreateUrl(sender.url ?? "")) return false;
    void chrome.storage.session.set({ [PUBLICATION_TAB]: {
      tabId: sender.tab.id, startedAt: message.startedAt, vehicleId: message.vehicleId,
    } }).then(() => sendResponse({ success: true })).catch(() => sendResponse({ success: false }));
    return true;
  }

  if (message.type === "LISTING_CONFIRMED") {
    const url = String(message.externalUrl ?? "");
    if (!isMarketplaceItemUrl(url)) {
      sendResponse({
        success: false,
        error:
          "Ouvrez l’annonce publiée avant de confirmer. L’URL doit être https://www.facebook.com/marketplace/item/<id>/.",
      });
      return false;
    }

    withStoredSettings(async (settings) => {
      try {
        if (message.automatic) {
          const binding = (await chrome.storage.session.get(PUBLICATION_TAB))[PUBLICATION_TAB];
          const pending = (await chrome.storage.local.get(PENDING_PUBLICATION_KEY))[PENDING_PUBLICATION_KEY];
          const intent = typeof message.intent === "string" ? message.intent : null;
          const current = pending && recoverPendingPublicationClick(pending, intent);
          if (!binding || sender.tab?.id !== binding.tabId || !current ||
              current.vehicle.id !== message.vehicleId || binding.vehicleId !== message.vehicleId ||
              current.startedAt !== binding.startedAt || current.startedAt !== message.startedAt ||
              !hasMatchingPublicationSessionIntent(current, intent)) {
            sendResponse({ success: false, error: "La préparation a changé. Vérifiez l’annonce dans Suivia." });
            return;
          }
        }
        const response = await apiFetch("/api/v1/extension/events", settings, {
          method: "POST",
          body: JSON.stringify({
            eventType: "listing_created",
            vehicleId: message.vehicleId,
            metadata: {
              externalUrl: url,
              externalId: message.externalId ?? undefined,
              source: message.automatic ? "extension_auto" : "extension",
            },
          }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          sendResponse({
            success: false,
            error: userFacingApiError(response.status, data),
            code: data.code,
          });
          return;
        }

        const stored = await chrome.storage.local.get(PENDING_PUBLICATION_KEY);
        if (stored[PENDING_PUBLICATION_KEY]?.vehicle?.id === message.vehicleId &&
            (message.startedAt == null || message.startedAt === stored[PENDING_PUBLICATION_KEY].startedAt)) {
          await chrome.storage.local.remove([PENDING_PUBLICATION_KEY, "pendingVehicle", "pendingStartedAt"]);
        }
        sendResponse({ success: true, ...data });
        void notifyListingSaved().catch(() => {});
      } catch {
        sendResponse({
          success: false,
          error: "Suivia Auto est inaccessible. Réessayez depuis l’annonce.",
        });
      }
    }, sendResponse);
    return true;
  }
  if (message.type === "CLAIM_MARKETPLACE_FORM") {
    void chrome.storage.session.get(COMPOSER_KEY).then(async (stored) => {
      const target = stored[COMPOSER_KEY];
      if (sender.tab?.id == null || target?.tabId !== sender.tab.id ||
          target.startedAt !== message.startedAt || target.vehicleId !== message.vehicleId ||
          Date.now() - target.startedAt > 10 * 60 * 1000) {
        sendResponse({ success: false });
        return;
      }
      await chrome.storage.session.remove(COMPOSER_KEY);
      sendResponse({ success: true });
    }).catch(() => sendResponse({ success: false }));
    return true;
  }
  if (message.type === "START_MARKETPLACE") {
    const vehicle = message.vehicle as { id?: string; year?: number; make?: string; model?: string } | undefined;
    if (!vehicle?.id || !vehicle?.year || !vehicle?.make || !vehicle?.model) {
      sendResponse({
        success: false,
        error: "La fiche véhicule est incomplète.",
      });
      return false;
    }

    withStoredSettings(async () => {
      // Bind this preparation to a single tab before Facebook can start loading.
      const tab = await chrome.tabs.create({ url: "about:blank", active: false });
      if (tab.id == null) throw new Error("Onglet inaccessible");
      const pending = { vehicle, startedAt: Date.now() };
      try {
        await chrome.storage.session.set({
          [COMPOSER_KEY]: { tabId: tab.id, startedAt: pending.startedAt, vehicleId: vehicle.id },
        });
        await chrome.storage.local.set({ [PENDING_PUBLICATION_KEY]: pending });
        await chrome.tabs.update(tab.id, {
          url: "https://www.facebook.com/marketplace/create/vehicle", active: true,
        });
      } catch {
        await chrome.tabs.remove(tab.id).catch(() => {});
        const stored = await chrome.storage.local.get(PENDING_PUBLICATION_KEY);
        if (stored[PENDING_PUBLICATION_KEY]?.startedAt === pending.startedAt) {
          await chrome.storage.local.remove(PENDING_PUBLICATION_KEY);
        }
        sendResponse({ success: false, error: "Marketplace n’a pas pu être ouvert." });
        return;
      }
      sendResponse({ success: true });
    }, sendResponse);
    return true;
  }
  if (message.type === "GET_VEHICLE_PHOTO") {
    withStoredSettings(async (settings) => {
      try {
        const vehicleId = encodeURIComponent(String(message.vehicleId ?? ""));
        const index = Number.isInteger(message.index) ? message.index : 0;
        const photo = typeof message.photoId === "string" && message.photoId
          ? `&photoId=${encodeURIComponent(message.photoId)}` : "";
        const response = await apiFetch(
          `/api/v1/extension/photos/${vehicleId}?index=${index}${photo}`,
          settings,
        );
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          sendResponse({
            success: false,
            error: userFacingApiError(
              response.status,
              data,
              "Photo inaccessible. Actualisez la fiche, puis réessayez.",
            ),
            retryable: response.status >= 500 || response.status === 408,
            code: (data as { code?: string }).code,
          });
          return;
        }

        const bytes = new Uint8Array(await response.arrayBuffer());
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 0x8000) {
          binary += String.fromCharCode(
            ...bytes.subarray(offset, offset + 0x8000),
          );
        }
        sendResponse({
          success: true,
          contentType: response.headers.get("content-type") ?? "image/jpeg",
          filename: response.headers.get("x-okauto-filename") ?? "vehicule.jpg",
          base64: btoa(binary),
        });
      } catch {
        sendResponse({
          success: false,
          retryable: true,
          error: "La photo n’a pas pu être préparée.",
        });
      }
    }, sendResponse);
    return true;
  }
  if (message.type === "LINK_LISTINGS") {
    withStoredSettings(async (settings) => {
      try {
        const listings = Array.isArray(message.listings) ? message.listings : [];
        if (listings.length === 0) {
          sendResponse({
            success: false,
            error: "Aucune annonce Marketplace à relier.",
          });
          return;
        }
        const batches = chunkItems(listings, LINK_LISTINGS_MAX_BATCH);
        let counts = emptyLinkListingCounts();
        const results: unknown[] = [];
        for (const batch of batches) {
          const response = await apiFetch(
            "/api/v1/extension/link-listings", settings,
            {
              method: "POST",
              body: JSON.stringify({ listings: batch }),
            },
          );
          const data = await response.json().catch(() => ({}));
          if (!response.ok) {
            sendResponse({
              success: false,
              error: userFacingApiError(
                response.status,
                data,
                "Les annonces n’ont pas pu être reliées. Réessayez.",
              ),
              code: data.code,
            });
            return;
          }
          counts = mergeLinkListingCounts(counts, data.counts);
          if (Array.isArray(data.results)) results.push(...data.results);
        }
        sendResponse({ success: true, counts, results });
      } catch {
        sendResponse({
          success: false,
          error: "Suivia Auto est inaccessible. Réessayez Relier mes annonces.",
        });
      }
    }, sendResponse);
    return true;
  }
  if (message.type === "RELIER_LISTINGS") {
    withStoredSettings(async () => {
      const tabs = await chrome.tabs.query({ url: "https://www.facebook.com/marketplace/*" });
      const preferred = tabs.find((tab) => shouldBulkRelierOnTabUrl(tab.url));
      if (preferred?.id != null) {
        try {
          await chrome.tabs.update(preferred.id, { active: true });
          const result = await chrome.tabs.sendMessage(preferred.id, { type: "RELIER_LISTINGS" });
          sendResponse(result ?? { success: false });
          return;
        } catch {
          // An old tab may no longer contain the current extension's content script.
        }
      }
      await chrome.storage.local.set({ [PENDING_RELIER_KEY]: true });
      try {
        await chrome.tabs.create({ url: MARKETPLACE_SELLING_URL });
        sendResponse({
          success: true,
          openedSellingPage: true,
          error: "Onglet Facebook ouvert. Connectez-vous pour relier vos annonces.",
        });
      } catch {
        await chrome.storage.local.remove(PENDING_RELIER_KEY);
        sendResponse({ success: false, error: "Impossible d’ouvrir vos annonces Marketplace." });
      }
    }, sendResponse);
    return true;
  }
  if (message.type === "REPORT_EXTENSION_EVENT") {
    withStoredSettings(async (settings) => {
      try {
        const response = await apiFetch("/api/v1/extension/events", settings, {
          method: "POST",
          body: JSON.stringify({
            eventType: message.eventType,
            vehicleId: message.vehicleId,
            listingId: message.listingId,
            metadata: message.metadata ?? {},
          }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          sendResponse({
            success: false,
            error: userFacingApiError(response.status, data),
            code: data.code,
          });
          return;
        }
        sendResponse({ success: true, ...data });
      } catch {
        sendResponse({
          success: false,
          error:
            "Suivia Auto est inaccessible. L’erreur de formulaire n’a pas pu être enregistrée.",
        });
      }
    }, sendResponse);
    return true;
  }
  return false;
}

// The website only uses app-bridge. Never expose a general-purpose external listener.
function isAllowedSenderOrigin(origin: string | undefined, type: unknown): boolean {
  if (origin === `chrome-extension://${chrome.runtime.id}`) {
    return type === "LISTING_CONFIRMED" || type === "START_MARKETPLACE" || type === "RELIER_LISTINGS";
  }
  if (isSuiviaWebOrigin(origin)) {
    return type === "START_MARKETPLACE" || type === "RELIER_LISTINGS";
  }
  return origin === "https://www.facebook.com" && (
    type === "LISTING_CONFIRMED" || type === "GET_VEHICLE_PHOTO" ||
    type === "LINK_LISTINGS" || type === "REPORT_EXTENSION_EVENT" ||
    type === "CLAIM_MARKETPLACE_FORM" || type === "REGISTER_PUBLICATION_TAB"
  );
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) =>
  handleRuntimeMessage(message, sender, sendResponse),
);
