import { sellerListings } from "../seller-listings";
import { renderVehicleVideo } from "../vehicle-video";
import {
  chromeRuntimeErrorFr,
  chunkItems,
  extractFacebookMarketplaceItemId,
  generateMarketplaceTitle,
  generateTemplateDescription,
  LINK_LISTINGS_MAX_BATCH,
  listingsFromAnchors,
  mergeLinkListingCounts,
  emptyLinkListingCounts,
  withStockInTitle,
} from "@okauto/shared/src/extension";
import {
  assignFilesToInput,
  countPhotoThumbnails,
  findPhotoFileInput,
  photoResponseToFile,
  readPhotoCounter,
  waitForPhotoFileInput,
  waitForPhotoThumbnails,
  waitForPredicate,
} from "../marketplace-photos";
import {
  createPendingPublication,
  detectMarketplaceSession,
  isMarketplaceCreateUrl,
  isMarketplaceItemUrl,
  isMarketplaceSellingUrl,
  isMarketplacePublishButtonLabel,
  isPendingPublicationFresh,
  findPublishedListingForVehicle,
  isFreshSellerPublication,
  MARKETPLACE_SELLING_URL,
  canConfirmPublicationCandidate,
  hasMatchingPublicationSessionIntent,
  recoverPendingPublicationClick,
  markPendingPublicationClicked,
  publicationSessionIntent,
  PUBLICATION_SESSION_INTENT_KEY,
  PENDING_PUBLICATION_KEY,
  PENDING_RELIER_KEY,
  type PendingPublication,
} from "../publication-tracking";
import {
  buildFillTelemetry,
  exceptionIssue,
  formatFatalBanner,
  formatPreparationStatus,
  missingFieldIssue,
  missingOptionIssue,
  toLegacyErrorLabels,
  type FillReport,
} from "../marketplace-fill-report";

export interface VehiclePayload {
  id: string;
  vin?: string;
  stockNumber?: string;
  year: number;
  make: string;
  model: string;
  trim?: string;
  mileage?: number;
  price?: number;
  title?: string;
  description?: string;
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
  sourceUrl?: string | null;
  includeCarfaxSourceUrl?: boolean;
  photos?: string[];
  photoIds?: string[];
}

/**
 * Versioned selector config for Facebook Marketplace create form.
 * Update selectors here when Facebook changes their DOM — no code deploy needed
 * beyond extension update.
 */
const SELECTORS = {
  v1: {
    vehicleType: [
      '[role="combobox"][aria-label*="Type de véhicule" i]',
      '[role="combobox"][aria-label*="Vehicle type" i]',
    ],
    year: [
      '[role="combobox"][aria-label="Année" i]',
      '[role="combobox"][aria-label="Year" i]',
    ],
    make: [
      '[role="combobox"][aria-label="Marque" i]',
      '[role="combobox"][aria-label="Make" i]',
    ],
    model: [
      'input[aria-label="Modèle" i]',
      'input[aria-label="Model" i]',
      'input[placeholder="Modèle" i]',
      'input[placeholder="Model" i]',
    ],
    mileage: [
      'input[aria-label*="Kilométrage" i]',
      'input[aria-label*="Mileage" i]',
      'input[placeholder*="Kilométrage" i]',
      'input[placeholder*="Mileage" i]',
    ],
    title: [
      'input[aria-label*="itle"]',
      'input[placeholder*="itle"]',
      'input[aria-label*="titre" i]',
      'input[placeholder*="titre" i]',
      '[data-testid="marketplace-composer-title-input"]',
    ],
    price: [
      'input[aria-label*="rice"]',
      'input[placeholder*="rice"]',
      'input[aria-label*="prix" i]',
      'input[placeholder*="prix" i]',
      '[data-testid="marketplace-composer-price-input"]',
    ],
    description: [
      'textarea[aria-label*="escription"]',
      'textarea[placeholder*="escription"]',
      'textarea[aria-label*="description" i]',
      'textarea[placeholder*="description" i]',
      '[data-testid="marketplace-composer-description-input"]',
    ],
    bodyStyle: [
      '[role="combobox"][aria-label*="Style de carrosserie" i]',
      '[role="combobox"][aria-label*="Body style" i]',
    ],
    interiorColor: [
      '[role="combobox"][aria-label*="Couleur intérieure" i]',
      '[role="combobox"][aria-label*="Interior color" i]',
    ],
    exteriorColor: [
      '[role="combobox"][aria-label*="Couleur extérieure" i]',
      '[role="combobox"][aria-label*="Exterior color" i]',
    ],
    fuelType: [
      '[role="combobox"][aria-label*="Type de carburant" i]',
      '[role="combobox"][aria-label*="Fuel type" i]',
    ],
    transmission: [
      '[role="combobox"][aria-label*="Boîte de vitesses" i]',
      '[role="combobox"][aria-label*="Boîte de vitesse" i]',
      '[role="combobox"][aria-label*="Transmission" i]',
    ],
    photo: [
      'input[type="file"][accept*="image"]',
    ],
    vin: [
      'input[aria-label*="VIN" i]',
      'input[aria-label*="NIV" i]',
      'input[aria-label*="identification du véhicule" i]',
      'input[aria-label*="Vehicle identification" i]',
      'input[placeholder*="VIN" i]',
      'input[placeholder*="NIV" i]',
    ],
    stockNumber: [
      'input[aria-label*="stock" i]',
      'input[placeholder*="stock" i]',
    ],
  },
};

function findElement(
  selectors: string[],
  labels: string[] = [],
): HTMLElement | null {
  const normalizedLabels = labels.map(normalizeOptionText);
  if (normalizedLabels.length > 0) {
    for (const label of Array.from(
      document.querySelectorAll<HTMLElement>("label"),
    )) {
      const labelText = normalizeOptionText(label.textContent ?? "");
      if (
        !normalizedLabels.some((candidate) => labelText.startsWith(candidate))
      )
        continue;

      if (label.matches('input, textarea, [role="combobox"]')) return label;
      const control = label.querySelector<HTMLElement>(
        'input, textarea, [role="combobox"]',
      );
      if (control) return control;
    }
  }

  for (const selector of selectors) {
    try {
      const el = document.querySelector<HTMLElement>(selector);
      if (el) return el;
    } catch {
      // Invalid selector, skip
    }
  }
  if (selectors.some(selector => selector.includes("combobox"))) {
    for (const control of Array.from(document.querySelectorAll<HTMLElement>('[role="combobox"]'))) {
      const label = (control.getAttribute("aria-labelledby") || "").split(/\s+/)
        .map(id => document.getElementById(id)?.textContent || "").join(" ");
      if (normalizedLabels.some(candidate => [label, control.innerText].some(text => normalizeOptionText(text || "").startsWith(candidate)))) return control;
    }
  }
  return null;
}

async function waitForElement(
  selectors: string[],
  labels: string[] = [],
  timeoutMs = 3500,
) {
  const existing = findElement(selectors, labels);
  if (existing) return existing;
  await waitForPredicate(() => findElement(selectors, labels) != null, timeoutMs);
  return findElement(selectors, labels);
}

function setInputValue(el: HTMLElement, value: string) {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    el.focus();
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      el instanceof HTMLInputElement
        ? HTMLInputElement.prototype
        : HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    nativeInputValueSetter?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new Event("blur", { bubbles: true }));
    el.blur();
  }
}

async function fillNumber(
  report: FillReport,
  field: "price" | "mileage",
  label: string,
  el: HTMLElement,
  amount: number,
) {
  const expected = String(Math.round(amount));
  setInputValue(el, expected);
  // React may replace the input or undo the edit after blur.
  await new Promise((resolve) => setTimeout(resolve, 150));
  const current = findElement(SELECTORS.v1[field],
    field === "price" ? ["Prix", "Price"] : ["Kilométrage", "Mileage"]);
  const raw = current instanceof HTMLInputElement ? current.value.trim() : "";
  const digits = raw.replace(/[$\s]/g, "").replace(/(?:CAD|km)$/i, "")
    .replace(/[.,]00$/, "").replace(/[.,](?=\d{3}(?:[.,]|$))/g, "");
  if (digits === expected) {
    report.filled.push(label);
  } else {
    report.issues.push({
      field, step: `fill_${field}`, reason: "partial",
      message: `Saisie du ${label} non confirmée par Facebook. Vérifiez la valeur attendue de ${expected} ${field === "price" ? "$" : "km"}.`,
    });
  }
}

function sendRuntimeMessage<T>(message: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chromeRuntimeErrorFr(chrome.runtime.lastError.message)));
        return;
      }
      resolve(response as T);
    });
  });
}

interface PhotoResponse {
  retryable?: boolean;
  success: boolean;
  error?: string;
  base64?: string;
  contentType?: string;
  filename?: string;
}

async function attachVehiclePhotos(vehicle: VehiclePayload, report: FillReport, composer: number) {
  const available = vehicle.photos?.length ?? 0;
  let input = await waitForPhotoFileInput(8000);
  if (!input) {
    return { attached: 0, requested: available, inputFound: false, step: "find_photo_input" };
  }

  const counter = readPhotoCounter();
  const capacity = counter ? counter.limit - counter.used : 20;
  const requested = Math.min(available, capacity);
  if (counter?.used) {
    return { attached: 0, requested, inputFound: true, step: "existing_photos",
      error: "Des photos sont déjà présentes. Vérifiez le véhicule et ouvrez un formulaire vide pour éviter de mélanger les annonces." };
  }
  if (available > requested) {
    report.issues.push({
      field: "photos", step: "photo_capacity", reason: "partial",
      message: counter
        ? `Le formulaire accepte ${capacity} photos sur les ${available} disponibles. La galerie complète reste dans Suivia.`
        : `Compteur Facebook non détecté. Suivia prépare les ${requested} premières photos sur ${available}. Vérifiez les places disponibles.`,
    });
  }

  const files: File[] = [];
  const missing: number[] = [];
  let firstError: string | undefined;
  // Keep vehicle order even if downloads finish out of order. Only retry a
  // failed download, never a batch that the form may already have accepted.
  const fetchOne = async (index: number) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (composer !== activeComposer || !isMarketplaceCreateUrl(location.href)) {
        throw new Error("Le formulaire a changé.");
      }
      const response = await sendRuntimeMessage<PhotoResponse>({
        type: "GET_VEHICLE_PHOTO",
        vehicleId: vehicle.id,
        photoId: vehicle.photoIds?.[index],
        index,
      }).catch((): PhotoResponse => ({ success: false, retryable: true, error: "Connexion à l’extension interrompue." }));
      if (response?.success && response.base64) {
        try {
          const file = photoResponseToFile(response, `${vehicle.stockNumber ?? vehicle.id}-photo-${index + 1}.jpg`);
          if (file?.size) return file;
        } catch { /* A malformed image should not discard the rest of the gallery. */ }
      }
      if (!response?.retryable || attempt === 1) {
        firstError ??= response?.error;
        return null;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return null;
  };

  let offset = 0;
  while (offset < available && files.length < requested) {
    // If a photo is unavailable, try later photos to fill the remaining slots.
    const count = Math.min(available - offset, requested - files.length);
    const batch: Array<File | null> = Array(count).fill(null);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(count, 3) }, async () => {
      while (next < count) {
        const i = next++;
        batch[i] = await fetchOne(offset + i);
      }
    }));
    batch.forEach((file, i) => {
      if (file) files.push(file);
      else missing.push(offset + i + 1);
    });
    offset += count;
    if (!files.length) break;
  }
  if (!files.length) {
    return { attached: 0, requested, inputFound: true, step: "fetch_photos", error: firstError };
  }
  if (missing.length) {
    report.issues.push({ field: "photos", step: "fetch_photos", reason: "partial",
      message: `Photos indisponibles dans la fiche : ${missing.join(", ")}. Actualisez Suivia et vérifiez les aperçus.` });
  }

  // Downloading the gallery can take long enough for React to replace the input.
  input = await waitForPhotoFileInput(8000);
  if (!input) return { attached: 0, requested, inputFound: false, step: "find_photo_input" };
  // A mixed picker receives photos and video in a single change event.
  // A second assignment to that picker could overwrite the photo selection.
  let uploads = files;
  const images: ImageBitmap[] = [];
  try {
    for (const file of files.slice(0, 6)) {
      try { images.push(await createImageBitmap(file, { resizeWidth: 960 })); } catch { /* skip unreadable photos */ }
    }
    const title = [vehicle.year, vehicle.make, vehicle.model, vehicle.trim].filter(Boolean).join(" ");
    const blob = await renderVehicleVideo(images, title, AbortSignal.timeout(45000));
    const ext = blob.type.includes("mp4") ? "mp4" : "webm";
    const file = new File([blob], `Suivia-${vehicle.stockNumber || vehicle.id}.${ext}`, { type: `video/${ext}` });
    if (composer !== activeComposer || !isMarketplaceCreateUrl(location.href)) throw new Error("Le formulaire a changé.");
    const mediaInputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]:not(:disabled)'));
    const accepts = (el: HTMLInputElement) => el.accept.toLowerCase().split(",").map(v => v.trim()).some(v => ["video/*", file.type, "." + ext].includes(v));
    input = await waitForPhotoFileInput(2000);
    const separate = mediaInputs.find(el => el !== input && accepts(el) && !/image|jpg|png/i.test(el.accept));
    if (separate && assignFilesToInput(separate, [file])) {
      report.filled.push("vidéo publicitaire transmise à Facebook (vérifiez son aperçu)");
    } else if (input?.multiple && accepts(input) && files.length < capacity) {
      uploads = [...files, file];
    } else {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = file.name;
      link.textContent = "Télécharger la vidéo du véhicule";
      link.style.cssText = "position:fixed;bottom:12px;right:12px;z-index:2147483647;background:white;color:#123;padding:12px";
      document.getElementById("suivia-video-download")?.remove();
      link.id = "suivia-video-download";
      document.body.append(link);
      const clear = () => { URL.revokeObjectURL(link.href); link.remove(); };
      window.addEventListener("pagehide", clear, { once: true });
      window.setTimeout(clear, 300000);
      report.issues.push({field:"video", step:"attach_video", reason:"partial", message:"Vidéo prête à télécharger. Les photos sont prioritaires dans le formulaire."});
    }
  } catch (error) {
    report.issues.push(exceptionIssue("video", "attach_video", error instanceof Error ? error.message : "Export impossible."));
  } finally {
    for (const image of images) image.close();
  }
  if (composer !== activeComposer || !isMarketplaceCreateUrl(location.href)) throw new Error("Le formulaire a changé.");
  input = await waitForPhotoFileInput(2000);
  if (!input) return { attached: 0, requested, inputFound: false, step: "find_photo_input" };
  if (readPhotoCounter()?.used) throw new Error("Les photos du formulaire ont changé. Vérifiez la fiche avant de continuer.");
  const previousThumbnails = counter ? 0 : countPhotoThumbnails();
  const submitted = assignFilesToInput(input, uploads);
  const assigned = Math.min(files.length, submitted);
  if (uploads.length > files.length && submitted === uploads.length) report.filled.push("vidéo publicitaire transmise à Facebook (vérifiez son aperçu)");
  if (assigned === 0) {
    return {
      attached: 0,
      requested,
      inputFound: true,
      step: "assign_files",
    };
  }

  const totalThumbnails = await waitForPhotoThumbnails(previousThumbnails + assigned, 15000, Boolean(counter));
  const thumbnails = Math.min(assigned, Math.max(0, totalThumbnails - previousThumbnails));
  return {
    attached: assigned,
    requested,
    inputFound: true,
    thumbnails,
    step: "verify_thumbnails",
  };
}

function normalizeOptionText(value: string) {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase("fr-CA");
}

async function selectComboboxOption(
  selectors: string[],
  fieldLabels: string[],
  optionLabels: string[],
): Promise<"ok" | "missing_field" | "missing_option"> {
  // Vehicle type selection can temporarily leave the old text make input
  // mounted while React loads the make dropdown. Wait for the actual control.
  const findCombobox = () => {
    const candidate = findElement(selectors, fieldLabels);
    return candidate?.matches('[role="combobox"]') &&
      !candidate.matches(':disabled, [aria-disabled="true"]') ? candidate : null;
  };
  if (!findCombobox()) await waitForPredicate(() => findCombobox() != null, 3500);
  let combobox = findCombobox();
  if (!combobox) return "missing_field";

  // Facebook does not always mount a popup for an offscreen/unfocused anchor.
  combobox.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  combobox.focus({ preventScroll: true });
  await new Promise(resolve => setTimeout(resolve, 100));
  combobox = findCombobox() ?? combobox;
  if (!combobox.isConnected) return "missing_field";
  combobox.focus({ preventScroll: true });
  combobox.click();
  let option: HTMLElement | undefined;
  const normalizedLabels = optionLabels.map(normalizeOptionText);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const controlledId = combobox.getAttribute("aria-controls");
    const root = (controlledId && document.getElementById(controlledId)) || document;
    option = Array.from(root.querySelectorAll<HTMLElement>('[role="option"]')).find(candidate =>
      candidate.getClientRects().length > 0 && normalizedLabels.includes(normalizeOptionText(candidate.textContent || "")));
    if (option) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!option) {
    // Facebook keeps its React portal open when a click lands outside the menu.
    // Escape closes only the combobox we just opened and prevents later fields
    // from reading options from a stale menu.
    combobox.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    combobox.dispatchEvent(
      new KeyboardEvent("keyup", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    combobox.blur();
    return "missing_option";
  }

  option.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  option.focus({ preventScroll: true });
  option.click();
  // A click is not proof that React committed the selected value.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = findElement(selectors, fieldLabels);
    if (current) {
      const value = current instanceof HTMLInputElement ? current.value : current.getAttribute("aria-valuetext");
      let text = normalizeOptionText(current.textContent ?? "");
      const prefix = fieldLabels.map(normalizeOptionText).find(label => text.startsWith(label));
      if (prefix) text = text.slice(prefix.length).trim();
      if (normalizedLabels.includes(normalizeOptionText(value ?? "")) || normalizedLabels.includes(text)) return "ok";
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  combobox.focus({ preventScroll: true });
  combobox.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
  return "missing_option";
}

function bodyStyleLabels(value?: string) {
  const normalized = normalizeOptionText(value ?? "");
  if (/suv|vus|utilitaire|crossover|multisegment/.test(normalized)) return ["VUS", "SUV", "Véhicule utilitaire sport", "Sport utility vehicle"];
  if (/truck|camion|pickup/.test(normalized)) return ["Camion","Camionnette","Truck","Pickup truck"];
  if (/sedan|berline/.test(normalized)) return ["Berline","Sedan"];
  if (/hatch|hayon/.test(normalized)) return ["À hayon","Hayon","Hatchback"];
  if (/coupe|coupé/.test(normalized)) return ["Coupé","Coupe"];
  if (/convertible|cabriolet|décapotable/.test(normalized)) return ["Décapotable","Cabriolet","Convertible"];
  if (/wagon|estate/.test(normalized)) return ["Familiale","Wagon","Estate"];
  if (/van|monospace/.test(normalized)) return ["Monospace","Minifourgonnette","Minivan","Van"];
  return [];
}

function exteriorColorLabels(value?: string) {
  const normalized = normalizeOptionText(value ?? "");
  const colorMap: Array<[RegExp, string[]]> = [
    [/blue|bleu/, ["Bleu", "Blue"]],
    [/black|noir/, ["Noir", "Black"]],
    [/white|blanc/, ["Blanc", "White"]],
    [/grey|gray|gris/, ["Gris", "Gray", "Grey"]],
    [/silver|argent/, ["Argent", "Silver"]],
    [/red|rouge/, ["Rouge", "Red"]],
    [/green|vert/, ["Vert", "Green"]],
    [/orange/, ["Orange"]],
    [/yellow|jaune/, ["Jaune", "Yellow"]],
    [/brown|marron|brun/, ["Marron", "Brun", "Brown"]],
    [/beige/, ["Beige"]],
    [/purple|violet/, ["Violet", "Purple"]],
  ];
  return colorMap.find(([pattern]) => pattern.test(normalized))?.[1] ?? [];
}

function fuelLabels(value?: string) {
  const normalized = normalizeOptionText(value ?? "");
  if (/plug|phev|rechargeable/.test(normalized))
    return ["Hybride rechargeable", "Plug-in hybrid"];
  if (/hybrid|hybride/.test(normalized)) return ["Hybride", "Hybrid"];
  if (/electric|électrique/.test(normalized)) return ["Électrique", "Electric"];
  if (/diesel/.test(normalized)) return ["Diesel"];
  if (/gas|essence/.test(normalized)) return ["Essence", "Gasoline"];
  return [];
}

function transmissionLabels(value?: string) {
  const normalized = normalizeOptionText(value ?? "");
  if (/manual|manuelle|manuel/.test(normalized))
    return ["Boîte de vitesses manuelle", "Transmission manuelle", "Manuelle", "Manual"];
  if (/auto|dsg|cvt/.test(normalized))
    return ["Boîte de vitesses automatique", "Transmission automatique", "Automatique", "Automatic"];
  return [];
}

function recordCombobox(
  report: FillReport,
  field: string,
  filledLabel: string,
  result: "ok" | "missing_field" | "missing_option",
  optionLabel: string,
) {
  if (result === "ok") {
    report.filled.push(filledLabel);
    return;
  }
  report.issues.push(
    result === "missing_field"
      ? missingFieldIssue(field)
      : missingOptionIssue(field, optionLabel),
  );
}

async function fillForm(vehicle: VehiclePayload, composer: number): Promise<FillReport> {
  const report: FillReport = { filled: [], issues: [] };
  const selectors = SELECTORS.v1;
  let currentField = "vehicleType";
  let currentStep = "select_vehicleType";

  const title = withStockInTitle(
    vehicle.title?.trim() ||
      generateMarketplaceTitle({
        year: vehicle.year,
        make: vehicle.make,
        model: vehicle.model,
        trim: vehicle.trim,
        mileage: vehicle.mileage,
      }),
    vehicle.stockNumber,
  );

  try {
    currentField = "vehicleType";
    currentStep = "select_vehicleType";
    recordCombobox(
      report,
      "vehicleType",
      "type de véhicule",
      await selectComboboxOption(
        selectors.vehicleType,
        ["Type de véhicule", "Vehicle type"],
        // Selecting the type mounts the make dropdown and vehicle details.
        // Facebook's fr-CA composer now uses "Voiture ou camion".
        ["Voiture ou camion", "Voiture/Camion", "Voiture / Camion", "Car/Truck", "Car / Truck", "Car or truck"],
      ),
      "Voiture ou camion",
    );

    currentField = "year";
    currentStep = "select_year";
    recordCombobox(
      report,
      "year",
      "année",
      await selectComboboxOption(
        selectors.year,
        ["Année", "Year"],
        [String(vehicle.year)],
      ),
      String(vehicle.year),
    );

    currentField = "make";
    currentStep = "select_make";
    recordCombobox(
      report,
      "make",
      "marque",
      await selectComboboxOption(
        selectors.make,
        ["Marque", "Make"],
        [vehicle.make],
      ),
      vehicle.make,
    );

    currentField = "model";
    currentStep = "fill_model";
    const modelEl = await waitForElement(selectors.model, ["Modèle", "Model"]);
    if (modelEl) {
      setInputValue(
        modelEl,
        [vehicle.model, vehicle.trim].filter(Boolean).join(" "),
      );
      report.filled.push("modèle");
    } else {
      report.issues.push(missingFieldIssue("model", "fill_model"));
    }

    if (vehicle.mileage != null && Number.isFinite(vehicle.mileage) && vehicle.mileage >= 0) {
      currentField = "mileage";
      currentStep = "fill_mileage";
      const mileageEl = await waitForElement(selectors.mileage, [
        "Kilométrage",
        "Mileage",
      ]);
      if (mileageEl) {
        await fillNumber(report, "mileage", "kilométrage", mileageEl, vehicle.mileage);
      } else {
        report.issues.push(missingFieldIssue("mileage", "fill_mileage"));
      }
    } else {
      report.issues.push({ field: "mileage", step: "fill_mileage", reason: "partial",
        message: "Kilométrage absent ou invalide. Vérifiez le compteur avant de publier." });
    }

    if (vehicle.vin?.trim()) {
      currentField = "vin";
      currentStep = "fill_vin";
      const vinEl = await waitForElement(
        selectors.vin,
        ["NIV", "VIN", "Numéro d'identification", "Vehicle identification"],
        800,
      );
      if (vinEl) {
        setInputValue(vinEl, vehicle.vin.trim());
        report.filled.push("NIV");
      }
    }

    if (vehicle.stockNumber?.trim()) {
      currentField = "stockNumber";
      currentStep = "fill_stockNumber";
      const stockEl = await waitForElement(
        selectors.stockNumber,
        ["Numéro de stock", "Stock"],
        500,
      );
      if (stockEl) {
        setInputValue(stockEl, vehicle.stockNumber.trim());
        report.filled.push("stock");
      }
    }

    currentField = "title";
    currentStep = "fill_title";
    const titleEl = await waitForElement(
      selectors.title,
      ["Titre", "Title"],
      500,
    );
    if (titleEl) {
      setInputValue(titleEl, title);
      report.filled.push("titre");
    }

    if (vehicle.price != null && Number.isFinite(vehicle.price) && Math.round(vehicle.price) > 0) {
      currentField = "price";
      currentStep = "fill_price";
      const priceEl = await waitForElement(selectors.price, ["Prix", "Price"]);
      if (priceEl) {
        await fillNumber(report, "price", "prix", priceEl, vehicle.price);
      } else {
        report.issues.push(missingFieldIssue("price", "fill_price"));
      }
    } else {
      report.issues.push({ field: "price", step: "fill_price", reason: "partial",
        message: "Prix absent ou invalide. Confirmez le prix de vente avant de publier." });
    }

    // Prefer the package reviewed in Suivia Auto, which includes the dealership's
    // contact details. Keep a local fallback for extension-only usage.
    const description =
      vehicle.description?.trim() ||
      generateTemplateDescription({
        ...vehicle,
        dealershipName: vehicle.dealershipName || "Votre concession",
        contactName: vehicle.contactName || "Votre conseiller",
        phone: vehicle.phone,
      });
    if (description) {
      currentField = "description";
      currentStep = "fill_description";
      const descEl = await waitForElement(selectors.description, [
        "Description",
      ]);
      if (descEl) {
        setInputValue(descEl, description);
        report.filled.push("description");
      } else {
        report.issues.push(missingFieldIssue("description", "fill_description"));
      }
    }

    for (const [field, french, english, labels] of [
      ["bodyStyle", "Style de carrosserie", "Body style", bodyStyleLabels(vehicle.bodyStyle)],
      ["interiorColor", "Couleur intérieure", "Interior color", exteriorColorLabels(vehicle.interiorColor)],
    ] as const) {
      currentField = field;
      currentStep = `select_${field}`;
      const value = vehicle[field]?.trim();
      if (!value) {
        report.issues.push({ field, step: currentStep, reason: "partial", message: `${french} à vérifier : la fiche véhicule ne fournit aucune valeur.` });
        continue;
      }
      const result = await selectComboboxOption(selectors[field], [french, english], [value, ...labels]);
      recordCombobox(report, field, french.toLowerCase(), result, value);
    }

    const mappedExteriorColorLabels = exteriorColorLabels(vehicle.exteriorColor);
    if (mappedExteriorColorLabels.length > 0) {
      currentField = "exteriorColor";
      currentStep = "select_exteriorColor";
      const result = await selectComboboxOption(
        selectors.exteriorColor,
        ["Couleur extérieure", "Exterior color"],
        mappedExteriorColorLabels,
      );
      recordCombobox(report, "exteriorColor", "couleur extérieure", result, vehicle.exteriorColor!);
    }

    const mappedFuelLabels = fuelLabels(vehicle.fuelType);
    if (mappedFuelLabels.length > 0) {
      currentField = "fuelType";
      currentStep = "select_fuelType";
      const result = await selectComboboxOption(
        selectors.fuelType,
        ["Type de carburant", "Fuel type"],
        mappedFuelLabels,
      );
      recordCombobox(report, "fuelType", "carburant", result, vehicle.fuelType!);
    }

    const mappedTransmissionLabels = transmissionLabels(vehicle.transmission);
    if (mappedTransmissionLabels.length > 0) {
      currentField = "transmission";
      currentStep = "select_transmission";
      const result = await selectComboboxOption(
        selectors.transmission,
        ["Boîte de vitesses", "Boîte de vitesse", "Transmission"],
        mappedTransmissionLabels,
      );
      recordCombobox(report, "transmission", "transmission", result, vehicle.transmission!);
    }

    const condition = findElement([
      '[role="combobox"][aria-label*="État du véhicule" i]',
      '[role="combobox"][aria-label*="Vehicle condition" i]',
    ], ["État du véhicule", "Vehicle condition"]);
    if (condition) {
      report.issues.push({ field: "condition", step: "review_condition", reason: "partial",
        message: "Vérifiez vous-même l’état du véhicule dans Facebook avant de publier." });
    }

    currentField = "photos";
    currentStep = "attach_photos";
    if (vehicle.photos?.length) {
      try {
        const photoResult = await attachVehiclePhotos(vehicle, report, composer);
        if (!photoResult.inputFound) {
          report.issues.push(missingFieldIssue("photos", photoResult.step));
        } else if (photoResult.attached > 0) {
          const confirmed = photoResult.thumbnails ?? 0;
          report.filled.push(
            `${confirmed}/${vehicle.photos.length} photos visibles dans le formulaire (${photoResult.attached} fichiers proposés)`,
          );
          if ((photoResult.thumbnails ?? 0) < photoResult.attached) {
            report.issues.push({
              field: "photos",
              step: "verify_thumbnails",
              reason: "partial",
              message:
                `Seulement ${confirmed} aperçu(s) sur ${photoResult.attached} fichiers proposés. Vérifiez les photos dans Facebook avant de publier.`,
            });
          }
        } else {
          report.issues.push({
            field: "photos",
            step: photoResult.step,
            reason: "partial",
            message: photoResult.error ?? "Champ Photos trouvé, mais aucune photo n'a pu être jointe. Vérifiez la connexion de l'extension dans Réglages.",
          });
        }
      } catch (error) {
        report.issues.push(
          exceptionIssue(
            "photos",
            "attach_photos",
            error instanceof Error ? error.message : "erreur inconnue",
          ),
        );
      }
    } else {
      report.issues.push({
        field: "photos",
        step: "attach_photos",
        reason: "partial",
        message: "Aucune photo sur la fiche véhicule (étape attach_photos).",
      });
    }
  } catch (error) {
    report.issues.push(
      exceptionIssue(
        currentField,
        currentStep,
        error instanceof Error ? error.message : "erreur inconnue",
      ),
    );
  }

  return report;
}

interface BannerOptions {
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
  tone?: "blue" | "green" | "red";
}

function mountAssistBanner(
  vehicle: VehiclePayload,
  statusText: string,
  options: BannerOptions = {},
) {
  const existing = document.getElementById("okauto-assist-banner");
  if (existing) existing.remove();

  const banner = document.createElement("div");
  banner.id = "okauto-assist-banner";
  const background =
    options.tone === "green"
      ? "#047857"
      : options.tone === "red"
        ? "#b91c1c"
        : "#1e40af";
  banner.style.cssText = `
    position: fixed; top: 0; left: 0; right: 0; z-index: 999999;
    background: ${background}; color: white; padding: 12px 20px;
    font-family: system-ui, sans-serif; font-size: 14px;
    display: flex; align-items: center; justify-content: space-between;
    box-shadow: 0 2px 8px rgba(0,0,0,0.2);
  `;

  const copy = document.createElement("div");
  const title = document.createElement("strong");
  title.textContent = "Assistant Suivia Auto";
  const identity = [
    `${vehicle.year} ${vehicle.make} ${vehicle.model}`,
    vehicle.stockNumber ? `Stock ${vehicle.stockNumber}` : null,
    vehicle.vin ? `NIV ${vehicle.vin}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  copy.append(title, document.createTextNode(` — ${identity}`));

  const status = document.createElement("div");
  status.id = "okauto-banner-status";
  status.style.cssText = "font-size:12px;opacity:0.95;margin-top:2px";
  status.textContent = statusText;
  copy.append(status);

  const actions = document.createElement("div");
  actions.style.cssText = "display:flex;gap:8px";

  let actionButton: HTMLButtonElement | null = null;
  if (options.actionLabel && options.onAction) {
    actionButton = document.createElement("button");
    actionButton.id = "okauto-banner-action";
    actionButton.textContent = options.actionLabel;
    actionButton.style.cssText =
      "background:#22c55e;color:white;border:none;padding:6px 16px;border-radius:6px;cursor:pointer;font-weight:600";
    actionButton.addEventListener("click", options.onAction);
    actions.append(actionButton);
  }

  const dismissButton = document.createElement("button");
  dismissButton.id = "okauto-dismiss-banner";
  dismissButton.textContent = "Fermer";
  dismissButton.style.cssText =
    "background:transparent;color:white;border:1px solid white;padding:6px 12px;border-radius:6px;cursor:pointer";
  actions.append(dismissButton);

  banner.append(copy, actions);

  document.body.prepend(banner);
  document.body.style.marginTop = "60px";

  dismissButton.addEventListener("click", () => {
    options.onDismiss?.();
    banner.remove();
    document.body.style.marginTop = "";
  });

  return { banner, status, actionButton };
}

function showPreparationBanner(vehicle: VehiclePayload, report: FillReport) {
  const tone = report.issues.length > 0 ? "red" : "blue";
  mountAssistBanner(
    vehicle,
    `${formatPreparationStatus(report)} Vérifiez les renseignements et les photos avant de publier dans Facebook.`,
    { tone },
  );
}

function reportFillTelemetry(vehicleId: string, report: FillReport) {
  const payload = buildFillTelemetry(vehicleId, report, window.location.href);
  void sendRuntimeMessage({
    type: "REPORT_EXTENSION_EVENT",
    ...payload,
  }).catch(() => {
    // Telemetry must never block publishing.
  });
}

let confirmationUrl: string | null = null;
let suggestedUrl: string | null = null;
let dismissedUrl: string | null = null;
let publicationTimer: number | null = null;
let activePendingPublication: PendingPublication<VehiclePayload> | null = null;

function getTabPublicationIntent(): string | null {
  try {
    return window.sessionStorage.getItem(PUBLICATION_SESSION_INTENT_KEY);
  } catch {
    return null;
  }
}

/** The canonical URL comes from the matched card; the browser may still be on /you/selling. */
function confirmPublishedListing(vehicle: VehiclePayload, externalUrl: string, automatic = false) {
  const itemId = extractFacebookMarketplaceItemId(externalUrl);
  if (!itemId) return;
  const canonicalUrl = `https://www.facebook.com/marketplace/item/${itemId}/`;
  if (confirmationUrl === canonicalUrl) return;
  confirmationUrl = canonicalUrl;

  const retry = () => {
    confirmationUrl = null;
    confirmPublishedListing(vehicle, canonicalUrl, automatic);
  };
  const { banner, status, actionButton } = mountAssistBanner(
    vehicle,
    "Annonce Facebook identifiée. Enregistrement dans Suivia Auto…",
    { actionLabel: "Réessayer", onAction: retry },
  );
  if (actionButton) actionButton.style.display = "none";

  chrome.runtime.sendMessage(
    {
      type: "LISTING_CONFIRMED",
      automatic,
      intent: getTabPublicationIntent(),
      startedAt: activePendingPublication?.startedAt,
      vehicleId: vehicle.id,
      externalUrl: canonicalUrl,
      externalId: itemId,
    },
    (response: {
      success?: boolean;
      error?: string;
      alreadyExists?: boolean;
      externalId?: string;
    } | undefined) => {
      const runtimeError = chrome.runtime.lastError;
      if (runtimeError || !response?.success) {
        // Keep the in-flight guard until the user deliberately retries:
        // the interval must not create a request storm on API errors.
        banner.style.background = "#b91c1c";
        status.textContent = response?.error ??
          runtimeError?.message ??
          "La publication n’a pas pu être enregistrée.";
        if (actionButton) actionButton.style.display = "";
        return;
      }

      banner.style.background = "#047857";
      try { window.sessionStorage.removeItem(PUBLICATION_SESSION_INTENT_KEY); } catch { /* fail closed */ }
      const linked = ` Annonce Facebook n° ${response.externalId || itemId}.`;
      status.textContent = response.alreadyExists
        ? `Cette publication était déjà enregistrée dans Suivia Auto.${linked}`
        : `Publication enregistrée dans Suivia Auto. Le véhicule apparaît maintenant dans « Publiées ».${linked}`;
    },
  );
}

/** Include inferred links for conflict detection and manual confirmation only. */
function getPublishedCandidatesFromCurrentPage(): Array<{
  externalUrl: string; title: string; text: string;
}> {
  const href = window.location.href;
  if (isMarketplaceSellingUrl(href)) return collectMarketplaceListingsFromDocument();
  if (!isMarketplaceItemUrl(href)) return [];
  return [{
    externalUrl: href,
    title: document.title,
    text: document.querySelector<HTMLElement>("main,[role=main]")?.innerText ?? "",
  }];
}

function isDirectRecentMatch(current: PendingPublication<VehiclePayload>, externalId: string) {
  const selling = isMarketplaceSellingUrl(location.href);
  if (!selling) {
    // A public item, or a recommendation on it, may belong to another seller.
    const main = document.querySelector<HTMLElement>("main,[role=main]");
    if (!main || !isMarketplaceItemUrl(location.href) ||
        main.querySelector('a[href*="/marketplace/item/"]')) return false;
    const owned = Array.from(main.querySelectorAll<HTMLAnchorElement>('a[href*="/marketplace/edit"]')).some(a => {
      const link = new URL(a.href, location.href);
      return a.getClientRects().length && link.origin === location.origin &&
        link.searchParams.get("listing_id") === externalId;
    });
    if (!owned) return false;
  }
  const direct = selling ? sellerListings(true) : getPublishedCandidatesFromCurrentPage();
  const match = findPublishedListingForVehicle(current, direct);
  if (match?.externalId !== externalId) return false;
  const card = direct.find(row => extractFacebookMarketplaceItemId(row.externalUrl) === externalId);
  return !!card && isFreshSellerPublication(card.text, current.publishClickedAt);
}

function promptPublishedListingConfirmation(
  vehicle: VehiclePayload,
  externalUrl: string,
) {
  const itemId = extractFacebookMarketplaceItemId(externalUrl);
  if (!itemId || suggestedUrl || confirmationUrl) return;
  const canonicalUrl = `https://www.facebook.com/marketplace/item/${itemId}/`;
  if (dismissedUrl === canonicalUrl) return;
  suggestedUrl = canonicalUrl;
  const { status } = mountAssistBanner(
    vehicle,
    `Annonce Facebook n° ${itemId} détectée. Confirmez que c’est bien l’annonce que vous venez de publier avant de la relier.`,
    {
      tone: "blue",
      actionLabel: "Confirmer la liaison",
      onDismiss: () => {
        if (suggestedUrl !== canonicalUrl) return;
        suggestedUrl = null;
        dismissedUrl = canonicalUrl;
      },
      onAction: () => {
        if (suggestedUrl !== canonicalUrl || confirmationUrl) return;
        chrome.storage.local.get([PENDING_PUBLICATION_KEY], (result) => {
          if (suggestedUrl !== canonicalUrl || confirmationUrl) return;
          const stored = result[PENDING_PUBLICATION_KEY] as
            PendingPublication<VehiclePayload> | undefined;
          const current = stored && recoverPendingPublicationClick(
            stored,
            getTabPublicationIntent(),
          );
          if (!current || current.vehicle.id !== vehicle.id ||
              !canConfirmPublicationCandidate(
                current,
                getTabPublicationIntent(),
                canonicalUrl,
                getPublishedCandidatesFromCurrentPage(),
              )) {
            status.textContent =
              "Liaison non confirmée : annonce absente, ambiguë ou confirmation expirée. Recommencez depuis Suivia Auto.";
            return;
          }
          suggestedUrl = null;
          confirmPublishedListing(vehicle, canonicalUrl);
        });
      },
    },
  );
}

function watchForPublishedListing(pending: PendingPublication<VehiclePayload>) {
  activePendingPublication = pending;
  let candidate: string | undefined;
  let offeredSellingPage = false;
  let promptedForItem = false;
  if (publicationTimer !== null) window.clearInterval(publicationTimer);
  const timer = window.setInterval(() => {
    chrome.storage.local.get([PENDING_PUBLICATION_KEY], (result) => {
      const stored = result[PENDING_PUBLICATION_KEY] as
        PendingPublication<VehiclePayload> | undefined;
      if (!stored ||
          stored.vehicle?.id !== pending.vehicle.id ||
          stored.startedAt !== pending.startedAt) {
        window.clearInterval(timer);
        if (publicationTimer === timer) publicationTimer = null;
        return;
      }
      if (!isPendingPublicationFresh(stored)) {
        window.clearInterval(timer);
        if (publicationTimer === timer) publicationTimer = null;
        chrome.storage.local.remove([
          PENDING_PUBLICATION_KEY, "pendingVehicle", "pendingStartedAt",
        ]);
        return;
      }
      const intent = getTabPublicationIntent();
      const current = recoverPendingPublicationClick(stored, intent);
      // Recover the click locally. Never write an old snapshot back to
      // shared extension storage: another Marketplace tab may have started
      // a newer vehicle while this storage callback was in flight.
      if (confirmationUrl || suggestedUrl ||
          !hasMatchingPublicationSessionIntent(current, intent)) return;
      const match = findPublishedListingForVehicle(
        current,
        getPublishedCandidatesFromCurrentPage(),
      );
      if (!match) {
        candidate = undefined;
        if (!promptedForItem && isMarketplaceSellingUrl(location.href) &&
            current.publishClickedAt && Date.now() - current.publishClickedAt > 7000) {
          promptedForItem = true;
          mountAssistBanner(current.vehicle,
            "Aucune annonce unique reconnue. Ouvrez la bonne annonce dans cet onglet pour vérifier son stock ou son NIV. Vous pouvez aussi coller son lien dans Suivia.");
        }
        if (!offeredSellingPage && !isMarketplaceCreateUrl(location.href) &&
            !isMarketplaceSellingUrl(location.href) && !isMarketplaceItemUrl(location.href)) {
          offeredSellingPage = true;
          mountAssistBanner(current.vehicle, "Ouvrez vos annonces pour retrouver le lien de la publication.", {
            actionLabel: "Voir mes annonces", onAction: () => location.assign(MARKETPLACE_SELLING_URL),
          });
        }
        return;
      }
      if (match.externalUrl === dismissedUrl) return;
      // Wait for two identical observations while Facebook renders the seller list.
      const fingerprint = [current.publishClickedAt, location.href, match.externalId].join("|");
      if (candidate !== fingerprint) {
        candidate = fingerprint;
        return;
      }
      if (isDirectRecentMatch(current, match.externalId)) {
        confirmPublishedListing(current.vehicle, match.externalUrl, true);
      } else {
        promptPublishedListingConfirmation(current.vehicle, match.externalUrl);
      }
    });
  }, 850);
  publicationTimer = timer;
}

// Observe the user's own Publish action. Never click Publish from the extension.
document.addEventListener("click", (event) => {
  if (!event.isTrusted || !isMarketplaceCreateUrl(window.location.href)) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  const control = target.closest<HTMLElement>('button, [role="button"]');
  if (!control) return;
  const label = control.getAttribute("aria-label") ?? "";
  if (!isMarketplacePublishButtonLabel(label) &&
      !isMarketplacePublishButtonLabel(control.textContent ?? "")) return;

  const current = activePendingPublication;
  if (!isPendingPublicationFresh(current) || !current?.vehicle?.id) return;
  if (control.matches(':disabled, [aria-disabled="true"]')) return;
  const clicked = markPendingPublicationClicked(current);
  const intent = publicationSessionIntent(clicked);
  if (!intent) return;
  // sessionStorage is tab-scoped and synchronous; fail closed if unavailable.
  try { window.sessionStorage.setItem(PUBLICATION_SESSION_INTENT_KEY, intent); }
  catch { return; }
  activePendingPublication = clicked;
  chrome.storage.local.set({ [PENDING_PUBLICATION_KEY]: clicked });
}, true);

let activeComposer = 0;

async function prepareMarketplaceForm(
  vehicle: VehiclePayload,
  startedAt: number,
) {
  mountAssistBanner(
    vehicle,
    `Préparation de l’annonce et des ${vehicle.photos?.length ?? 0} photo(s)…`,
  );
  watchForPublishedListing({ vehicle, startedAt });
  void sendRuntimeMessage({ type: "REGISTER_PUBLICATION_TAB", vehicleId: vehicle.id, startedAt }).catch(() => {});
  const composer = ++activeComposer;
  const fillResult = await fillForm(vehicle, composer);
  if (composer !== activeComposer || confirmationUrl || !isMarketplaceCreateUrl(location.href)) return fillResult;
  showPreparationBanner(vehicle, fillResult);
  reportFillTelemetry(vehicle.id, fillResult);
  return fillResult;
}

function beginPendingFlow(pending: PendingPublication<VehiclePayload>) {
  activePendingPublication = pending;
  if (!isPendingPublicationFresh(pending)) {
    chrome.storage.local.remove([
      PENDING_PUBLICATION_KEY,
      "pendingVehicle",
      "pendingStartedAt",
    ]);
    return;
  }

  const intent = getTabPublicationIntent();
  if (isMarketplaceItemUrl(window.location.href) || isMarketplaceSellingUrl(window.location.href) ||
      hasMatchingPublicationSessionIntent(recoverPendingPublicationClick(pending, intent), intent)) {
    watchForPublishedListing(pending);
    return;
  }

  if (isMarketplaceCreateUrl(window.location.href)) {
    void waitForPredicate(
      () =>
        Boolean(
          findElement(SELECTORS.v1.vehicleType, ["Type de véhicule", "Vehicle type"]) ||
          findPhotoFileInput(),
        ),
      12000,
    ).then((ready) => {
      if (!ready) {
        const report: FillReport = {
          filled: [],
          issues: [
            exceptionIssue(
              "vehicleType",
              "wait_create_form",
              "Le formulaire Marketplace n’est pas apparu. Connectez-vous à Facebook, puis réessayez.",
            ),
          ],
        };
        mountAssistBanner(
          pending.vehicle,
          formatFatalBanner(
            report,
            "Le formulaire Marketplace n’est pas apparu. Connectez-vous à Facebook, puis réessayez.",
          ),
          { tone: "red" },
        );
        reportFillTelemetry(pending.vehicle.id, report);
        return;
      }
      prepareMarketplaceForm(pending.vehicle, pending.startedAt).catch(
        (error) => {
          const fallback =
            error instanceof Error
              ? error.message
              : "Le formulaire n’a pas pu être préparé. Rechargez la page ou recommencez depuis Suivia Auto.";
          const report: FillReport = {
            filled: [],
            issues: [
              exceptionIssue(
                "vehicleType",
                "prepare_form",
                fallback,
              ),
            ],
          };
          mountAssistBanner(
            pending.vehicle,
            formatFatalBanner(report, fallback),
            { tone: "red" },
          );
          reportFillTelemetry(pending.vehicle.id, report);
        },
      );
    });
  }
}

function collectMarketplaceListingsFromDocument() {
  if (isMarketplaceSellingUrl(location.href)) return sellerListings();
  const title = document.querySelector("h1")?.textContent || document.title;
  const meta = document.querySelector('meta[property="og:description"]')?.getAttribute("content") || "";
  const recent = Array.from(document.querySelectorAll("time,span")).find(el =>
    el.childElementCount === 0 && /^(publié|listed).{0,35}(quelques secondes|à l.instant|just now|seconds ago)/i.test(el.textContent || ""));
  const description = [meta, recent?.textContent].filter(Boolean).join(" ");
  return listingsFromAnchors([{ href: location.href, title, text: description }]);
}

async function collectMarketplaceListingsUntilStable(timeoutMs = 12000) {
  const found = new Map<string, ReturnType<typeof sellerListings>[number]>();
  const start = Date.now();
  const heading = Array.from(document.querySelectorAll<HTMLElement>("h1,h2,h3,[role=heading]")).find(el => /^(vos annonces|your listings)$/i.test(el.innerText.trim()));
  let scroller: Element | null = heading?.parentElement || document.querySelector('[role="main"],main');
  while (scroller && scroller.scrollHeight <= scroller.clientHeight + 5) scroller = scroller.parentElement;
  scroller ??= document.scrollingElement;
  const original = scroller?.scrollTop || 0;
  let stable = 0;
  try {
    while (Date.now() - start < timeoutMs) {
      const size = found.size;
      for (const listing of collectMarketplaceListingsFromDocument()) found.set(listing.externalId, listing);
      const before = scroller?.scrollTop || 0;
      if (scroller && isMarketplaceSellingUrl(location.href)) scroller.scrollTop += Math.max(300, scroller.clientHeight * 0.8);
      stable = found.size === size && before === scroller?.scrollTop ? stable + 1 : 0;
      if (found.size && stable >= 4) break;
      await new Promise(resolve => setTimeout(resolve, 400));
    }
  } finally {
    if (scroller) scroller.scrollTop = original;
  }
  return [...found.values()];
}

function formatRelierSummary(data: {
  counts?: {
    linked?: number;
    alreadyLinked?: number;
    unmatched?: number;
    needsConfirmation?: number;
    error?: number;
  };
  results?: Array<{
    status?: string;
    stockNumber?: string | null;
    vin?: string | null;
    year?: number | null;
    make?: string | null;
    model?: string | null;
    title?: string | null;
  }>;
}): string {
  const counts = data.counts ?? {};
  const linked = counts.linked ?? 0;
  const already = counts.alreadyLinked ?? 0;
  const unmatched = counts.unmatched ?? 0;
  const needsConfirmation = counts.needsConfirmation ?? 0;
  const errors = counts.error ?? 0;
  const parts = [
    linked === 1 ? "1 annonce reliée" : `${linked} annonces reliées`,
    already > 0
      ? already === 1
        ? "1 déjà liée"
        : `${already} déjà liées`
      : null,
    unmatched > 0
      ? unmatched === 1
        ? "1 sans correspondance"
        : `${unmatched} sans correspondance`
      : null,
    needsConfirmation > 0
      ? needsConfirmation === 1
        ? "1 correspondance approximative à confirmer"
        : `${needsConfirmation} correspondances approximatives à confirmer`
      : null,
    errors > 0 ? `${errors} en erreur` : null,
  ].filter(Boolean);
  const unmatchedTitles = (data.results ?? [])
    .filter((result) => result.status === "unmatched")
    .map((result) => result.title)
    .filter(Boolean)
    .slice(0, 2);
  const hint =
    unmatched > 0
      ? ` Ouvrez l’annonce${unmatchedTitles.length ? ` (${unmatchedTitles.join(", ")})` : ""} puis choisissez le véhicule dans Suivia.`
      : "";
  return `${parts.join(" · ")}.${hint}`;
}

async function relierMarketplaceListings() {
  const placeholder: VehiclePayload = {
    id: "relier",
    year: new Date().getFullYear(),
    make: "Suivia",
    model: "Auto",
  };
  const session = detectMarketplaceSession(document);
  if (session === "logged_out" && document.querySelector('input[type="password"]')) {
    return {
      success: false,
      listings: [],
      error:
        "Connectez-vous à Facebook dans cet onglet, puis relancez Relier mes annonces. Sans session, Marketplace est vide.",
    };
  }
  if (!isMarketplaceSellingUrl(window.location.href) && !isMarketplaceItemUrl(window.location.href)) {
    return {
      success: false,
      listings: [],
      error:
        "Ouvrez « Vos annonces » (Marketplace → Vous) dans cet onglet Facebook connecté, puis relancez Relier mes annonces.",
    };
  }
  const { banner, status } = mountAssistBanner(
    placeholder,
    "Lecture de vos annonces Marketplace…",
  );

  await waitForPredicate(
    () =>
      detectMarketplaceSession(document) === "logged_in" ||
      document.querySelectorAll('a[href*="/marketplace/item/"]').length > 0,
    8000,
  );
  const listings = await collectMarketplaceListingsUntilStable();
  if (listings.length === 0) {
    banner.style.background = "#b91c1c";
    const laterSession = detectMarketplaceSession(document);
    status.textContent =
      laterSession === "logged_out"
        ? "Connectez-vous à Facebook dans cet onglet, puis relancez Relier mes annonces. Sans session, Marketplace est vide."
        : "Aucun identifiant d’annonce détecté sur cette page. Faites défiler vos annonces pour les charger, puis relancez la lecture.";
    return {
      success: false,
      listings: [],
      error: status.textContent,
    };
  }

  status.textContent = `${listings.length} annonce${listings.length > 1 ? "s" : ""} trouvée${listings.length > 1 ? "s" : ""}. Correspondance avec l’inventaire Suivia…`;

  type RelierResponse = {
    success?: boolean;
    error?: string;
    counts?: {
      linked?: number;
      alreadyLinked?: number;
      unmatched?: number;
      needsConfirmation?: number;
      error?: number;
    };
    results?: Array<{
      status?: string;
      stockNumber?: string | null;
      vin?: string | null;
      year?: number | null;
      make?: string | null;
      model?: string | null;
      title?: string | null;
    }>;
  };
  const batches = chunkItems(listings, LINK_LISTINGS_MAX_BATCH);
  let counts = emptyLinkListingCounts();
  const results: NonNullable<RelierResponse["results"]> = [];
  let response: RelierResponse = { success: true, counts, results };
  for (const [index, batch] of batches.entries()) {
    if (batches.length > 1) {
      status.textContent = `Correspondance avec l’inventaire Suivia… lot ${index + 1}/${batches.length}`;
    }
    const batchResponse: RelierResponse = await sendRuntimeMessage<RelierResponse>(
      {
        type: "LINK_LISTINGS",
        listings: batch,
      },
    ).catch(() => ({
      success: false,
      error: "Suivia Auto est inaccessible. Réessayez Relier mes annonces.",
    }));
    if (!batchResponse.success) {
      response = batchResponse;
      break;
    }
    counts = mergeLinkListingCounts(counts, batchResponse.counts);
    results.push(...(batchResponse.results ?? []));
    response = { success: true, counts, results };
  }

  if (!response.success) {
    banner.style.background = "#b91c1c";
    status.textContent =
      response.error ?? "Les annonces n’ont pas pu être reliées.";
    return response;
  }

  const unmatched = response.counts?.unmatched ?? 0;
  const needsConfirmation = response.counts?.needsConfirmation ?? 0;
  banner.style.background =
    unmatched > 0 || needsConfirmation > 0 ? "#1e40af" : "#047857";
  status.textContent = formatRelierSummary(response);
  return response;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "RELIER_LISTINGS") {
    relierMarketplaceListings()
      .then((result) => sendResponse({ success: Boolean(result.success), ...result }))
      .catch((error) =>
        sendResponse({
          success: false,
          error:
            error instanceof Error
              ? error.message
              : "Relier mes annonces a échoué.",
        }),
      );
    return true;
  }
  if (message.type === "FILL_MARKETPLACE_FORM") {
    const vehicle = message.vehicle as VehiclePayload;
    confirmationUrl = null;
    suggestedUrl = null;
    dismissedUrl = null;
    try { window.sessionStorage.removeItem(PUBLICATION_SESSION_INTENT_KEY); } catch { /* fail closed */ }
    const pending = createPendingPublication(vehicle);
    chrome.storage.local.set({ [PENDING_PUBLICATION_KEY]: pending });
    prepareMarketplaceForm(vehicle, pending.startedAt)
      .then((result) =>
        sendResponse({
          success: true,
          filled: result.filled,
          errors: toLegacyErrorLabels(result),
          issues: result.issues,
        }),
      )
      .catch((error) => {
        const message =
          error instanceof Error ? error.message : "Remplissage impossible";
        const report: FillReport = {
          filled: [],
          issues: [exceptionIssue("vehicleType", "prepare_form", message)],
        };
        mountAssistBanner(vehicle, formatFatalBanner(report, message), {
          tone: "red",
        });
        reportFillTelemetry(vehicle.id, report);
        sendResponse({
          success: false,
          filled: [],
          errors: toLegacyErrorLabels(report),
          issues: report.issues,
        });
      });
    return true;
  }
  return false;
});

// Preserve a pending vehicle across navigation. Only a recent user Publish click
// followed by a unique matching item in the seller's listings can auto-link it.
chrome.storage.local.get(
  [PENDING_PUBLICATION_KEY, PENDING_RELIER_KEY, "pendingVehicle", "pendingStartedAt"],
  (result) => {
    if (result[PENDING_RELIER_KEY] && isMarketplaceSellingUrl(location.href)) {
      chrome.storage.local.remove([PENDING_RELIER_KEY]);
      void waitForPredicate(
        () =>
          detectMarketplaceSession(document) !== "unknown" ||
          isMarketplaceSellingUrl(window.location.href) ||
          isMarketplaceItemUrl(window.location.href),
        10000,
      ).then(() => {
        void relierMarketplaceListings();
      });
    }
    let pending = result[PENDING_PUBLICATION_KEY] as
      PendingPublication<VehiclePayload> | undefined;
    if (!pending && result.pendingVehicle) {
      pending = createPendingPublication(
        result.pendingVehicle as VehiclePayload,
        Number(result.pendingStartedAt) || Date.now(),
      );
      chrome.storage.local.set({ [PENDING_PUBLICATION_KEY]: pending });
      chrome.storage.local.remove(["pendingVehicle", "pendingStartedAt"]);
    }

    if (!pending) return;
    if (isMarketplaceCreateUrl(location.href)) {
      // An unrelated or reloaded composer must not receive the previous vehicle.
      const target = pending;
      void sendRuntimeMessage<{ success: boolean }>({
        type: "CLAIM_MARKETPLACE_FORM",
        vehicleId: target.vehicle.id,
        startedAt: target.startedAt,
      }).then((claim) => {
        if (claim?.success && activeComposer === 0) beginPendingFlow(target);
      }).catch(() => {});
    } else {
      beginPendingFlow(pending);
    }
  },
);
