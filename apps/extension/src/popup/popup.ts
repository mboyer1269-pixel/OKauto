import { apiFetch, apiOrigin, getSettings, sessionKeys, type Settings } from "../suivia-api";
import { extractFacebookMarketplaceItemId, userFacingApiError } from "@okauto/shared/src/extension";
import {
  filterVehicles,
  formatVehicleMeta,
  formatVehicleVin,
  vehicleHeading,
} from "../popup-inventory";
import {
  isMarketplaceCreateUrl,
  isMarketplaceItemUrl,
} from "../publication-tracking";

interface Vehicle {
  id: string;
  vin?: string;
  stockNumber?: string;
  year: number;
  make: string;
  model: string;
  trim?: string;
  mileage?: number;
  price?: number;
  description?: string;
  title?: string;
  contactName?: string;
  dealershipName?: string;
  phone?: string;
  exteriorColor?: string;
  interiorColor?: string;
  bodyStyle?: string;
  condition?: string;
  fuelType?: string;
  transmission?: string;
  drivetrain?: string;
  engine?: string;
  features?: string[];
  photos?: string[];
  photoCount?: number;
  hasActiveListing?: boolean;
}

let inventory: Vehicle[] = [];
let lastSearch = "";
let activeTabIsMarketplaceItem = false;
let inventoryRequest = 0;
let currentPage = 0;
let searchTimer: number | undefined;
const loadMore = document.getElementById("load-more") as HTMLButtonElement;
const searchField = document.getElementById("vehicle-search") as HTMLInputElement;
const keyField = document.getElementById("api-key") as HTMLInputElement;
const urlField = document.getElementById("api-url") as HTMLInputElement;

function resetInventory() {
  inventoryRequest++;
  window.clearTimeout(searchTimer);
  inventory = [];
  currentPage = 0;
  lastSearch = "";
  searchField.value = "";
  loadMore.hidden = true;
  document.getElementById("vehicle-list")!.replaceChildren();
  document.getElementById("org-name")!.textContent = "Assistant de publication";
  document.getElementById("loading")!.style.display = "none";
}

function showError(msg: string) {
  const el = document.getElementById("error")!;
  el.textContent = msg;
  el.style.display = "block";
}

function hideError() {
  const el = document.getElementById("error")!;
  el.style.display = "none";
}

function renderVehicles(vehicles: Vehicle[]) {
  const list = document.getElementById("vehicle-list")!;
  const loading = document.getElementById("loading")!;
  loading.style.display = "none";

  const visible = filterVehicles(vehicles, lastSearch);
  if (visible.length === 0) {
    const status = document.createElement("div");
    status.className = "status";
    status.textContent = lastSearch
      ? "Aucun véhicule ne correspond à ce stock ou NIV."
      : "Aucun véhicule trouvé.";
    list.replaceChildren(status);
    return;
  }

  const cards = visible.map((vehicle) => {
    const card = document.createElement("div");
    card.className = "vehicle-card";

    const thumbnail = vehicle.photos?.[0];
    if (thumbnail && isSafeImageUrl(thumbnail)) {
      const image = document.createElement("img");
      image.src = thumbnail;
      image.alt = "";
      image.loading = "lazy";
      card.append(image);
    } else {
      const placeholder = document.createElement("div");
      placeholder.className = "vehicle-placeholder";
      card.append(placeholder);
    }

    const info = document.createElement("div");
    info.className = "vehicle-info";
    const heading = document.createElement("h3");
    heading.textContent = vehicleHeading(vehicle);
    const details = document.createElement("p");
    details.textContent = formatVehicleMeta(vehicle);
    info.append(heading, details);
    const vinLabel = formatVehicleVin(vehicle);
    if (vinLabel) {
      const vinLine = document.createElement("p");
      vinLine.className = "vehicle-vin";
      vinLine.textContent = vinLabel;
      vinLine.title = "Cliquez pour copier le NIV";
      vinLine.addEventListener("click", async (event) => {
        event.stopPropagation();
        if (!vehicle.vin) return;
        try {
          await navigator.clipboard.writeText(vehicle.vin);
          vinLine.textContent = "NIV copié";
          window.setTimeout(() => {
            vinLine.textContent = vinLabel;
          }, 1200);
        } catch {
          // Clipboard can be blocked in some extension contexts.
        }
      });
      info.append(vinLine);
    }
    if (vehicle.hasActiveListing) {
      const badge = document.createElement("span");
      badge.className = "badge badge-listed";
      badge.textContent = "Publiée par vous";
      info.append(badge);
    }

    const button = document.createElement("button");
    button.className = "btn-assist";
    if (activeTabIsMarketplaceItem) {
      button.textContent = vehicle.hasActiveListing ? "Mettre à jour le lien" : "Relier";
      button.disabled = false;
    } else {
      button.textContent = vehicle.hasActiveListing ? "Déjà publiée" : "Publier";
      button.disabled = Boolean(vehicle.hasActiveListing);
    }
    button.addEventListener("click", async () => {
      button.disabled = true;
      button.textContent = activeTabIsMarketplaceItem ? "Liaison…" : "Préparation…";
      const originalLabel = activeTabIsMarketplaceItem
        ? vehicle.hasActiveListing ? "Mettre à jour le lien" : "Relier"
        : "Publier";
      try {
        await assistListing(vehicle);
      } catch {
        showError("Actualisez l’onglet Facebook et réessayez depuis Suivia.");
      } finally {
        button.disabled = false;
        button.textContent = originalLabel;
      }
    });

    card.append(info, button);
    return card;
  });
  list.replaceChildren(...cards);
}

function isSafeImageUrl(value: string) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

async function loadInventory(settings: Settings, search = "", page = 1) {
  const request = ++inventoryRequest;
  lastSearch = search;
  loadMore.disabled = true;
  if (page === 1) {
    loadMore.hidden = true;
    document.getElementById("vehicle-list")!.replaceChildren();
  }
  hideError();
  document.getElementById("loading")!.style.display = "block";

  try {
    const params = new URLSearchParams({ limit: "50", page: String(page) });
    if (search) params.set("search", search);
    const res = await apiFetch(`/api/v1/extension?${params}`, settings);
    if (request !== inventoryRequest) return;
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      if (request !== inventoryRequest) return;
      throw new Error(
        userFacingApiError(
          res.status,
          err,
          "Impossible de charger l’inventaire. Vérifiez la clé API et l’URL dans Réglages.",
        ),
      );
    }
    const data = await res.json();
    if (request !== inventoryRequest) return;
    document.getElementById("org-name")!.textContent =
      data.organization?.name ?? "Assistant Suivia";
    const vehicles: Vehicle[] = (data.vehicles ?? []).map((vehicle: Vehicle) => ({
      ...vehicle,
      contactName: vehicle.contactName || data.user?.name,
      dealershipName: vehicle.dealershipName || data.organization?.name,
      phone: vehicle.phone || data.organization?.phone,
    }));
    const combined = page === 1 ? vehicles : [...inventory, ...vehicles];
    inventory = [...new Map(combined.map((v) => [v.id, v])).values()];
    currentPage = page;
    loadMore.hidden = !(page < data.pagination?.totalPages);
    loadMore.textContent = `Afficher la suite (${inventory.length} sur ${data.pagination?.total ?? inventory.length})`;
    renderVehicles(inventory);
  } catch (err) {
    if (request !== inventoryRequest) return;
    document.getElementById("loading")!.style.display = "none";
    showError(err instanceof TypeError ? "Impossible de joindre Suivia. Vérifiez votre connexion." : err instanceof Error ? err.message : "Connexion impossible");
  } finally {
    if (request === inventoryRequest) loadMore.disabled = false;
  }
}

async function assistListing(vehicle: Vehicle) {
  const settings = await getSettings();
  if (!settings.apiKey) {
    showError("Ajoutez une clé API dans l’onglet Réglages.");
    return;
  }

  try {
    const response = await apiFetch(
      `/api/v1/extension/vehicles/${encodeURIComponent(vehicle.id)}`,
      settings,
    );
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.vehicle) {
      throw new Error(
        userFacingApiError(
          response.status,
          data,
          "La fiche complète est inaccessible. Actualisez l’inventaire, puis réessayez.",
        ),
      );
    }
    vehicle = data.vehicle as Vehicle;
  } catch (error) {
    showError(
      error instanceof Error ? error.message : "Préparation impossible.",
    );
    return;
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (tab?.url && isMarketplaceItemUrl(tab.url)) {
    const response = await chrome.runtime.sendMessage({
      type: "LISTING_CONFIRMED",
      vehicleId: vehicle.id,
      externalUrl: tab.url,
      externalId: extractFacebookMarketplaceItemId(tab.url),
    });
    if (!response?.success) {
      showError(response?.error ?? "L’annonce ouverte n’a pas pu être reliée. Réessayez.");
      return;
    }
    const linked = inventory.find((item) => item.id === vehicle.id);
    if (linked) linked.hasActiveListing = true;
    renderVehicles(inventory);
    return;
  }

  if (vehicle.hasActiveListing) {
    showError("Cette annonce est déjà publiée. Actualisez votre inventaire.");
    return;
  }
  if (tab?.id && tab.url && isMarketplaceCreateUrl(tab.url)) {
    const result = await chrome.tabs.sendMessage(tab.id, { type: "FILL_MARKETPLACE_FORM", vehicle });
    if (!result?.success) throw new Error("Facebook inaccessible");
  } else {
    const result = await chrome.runtime.sendMessage({ type: "START_MARKETPLACE", vehicle });
    if (!result?.success) {
      showError(result?.error ?? "Marketplace n’a pas pu être ouvert.");
      return;
    }
  }
  window.close();
}

async function relierMesAnnonces() {
  hideError();
  const button = document.getElementById("relier-listings") as HTMLButtonElement;
  button.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: "RELIER_LISTINGS" });
    if (!result?.success) {
      showError(result?.error ?? "Les annonces n’ont pas pu être reliées. Réessayez.");
      return;
    }
    window.close();
  } catch {
    showError("Actualisez Facebook et réessayez.");
  } finally {
    button.disabled = false;
  }
}

// Tab switching
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document
      .querySelectorAll(".tab")
      .forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");
    const tabName = (tab as HTMLElement).dataset.tab!;
    document.getElementById("tab-inventory")!.style.display =
      tabName === "inventory" ? "block" : "none";
    document.getElementById("tab-settings")!.style.display =
      tabName === "settings" ? "block" : "none";
  });
});

const saveButton = document.getElementById("save-settings") as HTMLButtonElement;
saveButton.addEventListener("click", async () => {
  hideError();
  saveButton.disabled = true;
  saveButton.textContent = "Vérification en cours…";
  try {
    const apiUrl = apiOrigin(urlField.value);
    const apiKey = keyField.value.trim();
    if (!apiKey) throw new Error("Collez votre clé personnelle Suivia.");
    const settings = { apiUrl, apiKey };
    const response = await apiFetch("/api/v1/extension?limit=1", settings);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(userFacingApiError(response.status, data));
    if (!data.user?.id || !data.organization?.id) throw new Error("Réponse de Suivia invalide.");
    const previous = await getSettings();
    if (previous.apiKey !== apiKey || previous.apiUrl !== apiUrl) {
      await chrome.storage.local.remove(sessionKeys.filter((key) => key !== "apiKey"));
    }
    await chrome.storage.local.set(settings);
    urlField.value = apiUrl;
    keyField.value = apiKey;
    resetInventory();
    document.querySelector<HTMLElement>('[data-tab="inventory"]')!.click();
    await loadInventory(settings);
  } catch (error) {
    showError(error instanceof TypeError || error instanceof DOMException
      ? "Connexion impossible. Vérifiez votre réseau et l’adresse de Suivia."
      : error instanceof Error ? error.message : "Connexion impossible.");
  } finally {
    saveButton.disabled = false;
    saveButton.textContent = "Enregistrer et connecter";
  }
});

loadMore.addEventListener("click", async () => {
  const request = inventoryRequest;
  const settings = await getSettings();
  if (request === inventoryRequest && settings.apiKey) {
    await loadInventory(settings, lastSearch, currentPage + 1);
  }
});

document
  .getElementById("vehicle-search")!
  .addEventListener("input", (event) => {
    window.clearTimeout(searchTimer);
    const query = (event.target as HTMLInputElement).value.trim();
    const request = ++inventoryRequest;
    loadMore.hidden = true;
    lastSearch = query;
    renderVehicles(inventory);
    searchTimer = window.setTimeout(async () => {
      const settings = await getSettings();
      if (!settings.apiKey || request !== inventoryRequest) return;
      await loadInventory(settings, query);
    }, 250);
  });

document
  .getElementById("relier-listings")!
  .addEventListener("click", () => {
    void relierMesAnnonces();
  });

document.getElementById("forget-local-key")?.addEventListener("click", () => {
  void (async () => {
    await chrome.storage.local.remove(sessionKeys);
    resetInventory();
    keyField.value = "";
    hideError();
    document.getElementById("loading")!.style.display = "none";
    const status = document.createElement("div");
    status.className = "status";
    status.textContent = "Clé locale effacée. Collez une nouvelle clé active.";
    document.getElementById("vehicle-list")!.replaceChildren(status);
  })();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.apiKey?.oldValue && !changes.apiKey.newValue) {
    resetInventory();
    if (keyField.value === changes.apiKey.oldValue) keyField.value = "";
    showError("Clé absente ou expirée. Reconnectez l’extension dans Réglages.");
  }
});

// Init
(async () => {
  const settings = await getSettings();
  document.getElementById("extension-version")!.textContent = chrome.runtime.getManifest().version;
  urlField.value = settings.apiUrl;
  keyField.value = settings.apiKey;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTabIsMarketplaceItem = Boolean(tab?.url && isMarketplaceItemUrl(tab.url));

  if (settings.apiKey) {
    loadInventory(settings);
  } else {
    document.getElementById("loading")!.style.display = "none";
    const status = document.createElement("div");
    status.className = "status";
    status.textContent = "Ajoutez votre clé API dans Réglages pour commencer.";
    document.getElementById("vehicle-list")!.replaceChildren(status);
  }
})();
