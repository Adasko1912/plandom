<script lang="ts">
  import { get } from 'svelte/store';
  import { untrack } from 'svelte';
  import { t } from '#lib/i18n/index.ts';
  import { modalDialog } from '#lib/utils/modalDialog.ts';
  import type { BackgroundImage } from '#lib/models/types.ts';
  import {
    addFloor, beginUndoGroup, calibrationMode, calibrationPoints, canvasCamX, canvasCamY, currentProject, endUndoGroup,
    selectedTool, setActiveFloor, setFloorBackgrounds,
  } from '#lib/stores/project.ts';
  import {
    DRAWING_SCALES, PLAN_FILE_COUNT_LIMIT, PLAN_FILE_LIMIT, cmPerPixelForDrawing, droppedPlanFiles, isMacMetadataFile, openPdfPlan,
    loadDrawingScale, parseDrawingScale, saveDrawingScale, sheetBaseName, sniffPlanFile, suggestFloorTargets, type PdfPlan,
  } from '#lib/utils/planImport.ts';

  let { open = $bindable(false) }: { open: boolean } = $props();

  type ScaleChoice = 'calibrate' | 'custom' | `${(typeof DRAWING_SCALES)[number]}`;
  /** One chosen file. */
  interface Source { id: number; name: string; pdf: PdfPlan | null; imageUrl: string | null; pageCount: number }
  /** One page of a file and the floor it goes under: a floor id, NEW or SKIP. */
  interface Sheet { id: number; source: Source; page: number; target: string; preview: string | null }
  const NEW = 'new', SKIP = 'skip';

  let sources = $state.raw<Source[]>([]);
  let sheets = $state.raw<Sheet[]>([]);
  let scaleChoice = $state<ScaleChoice>('100');
  let customScale = $state('');
  let reading = $state<string | null>(null);
  let placing = $state(false);
  let errors = $state.raw<string[]>([]);
  let input = $state<HTMLInputElement>();
  let nextId = 1;
  /** Bumped on close, so work still running for discarded files stops touching the dialog. */
  let generation = 0;

  const floors = $derived($currentProject?.floors ?? []);
  const busy = $derived(reading !== null || placing);
  const hasPdf = $derived(sheets.some(sheet => sheet.source.pdf));
  const hasImage = $derived(sheets.some(sheet => sheet.source.imageUrl));
  const placed = $derived(sheets.filter(sheet => sheet.target !== SKIP));
  const customValid = $derived(parseDrawingScale(customScale) !== null);
  const needsCalibration = $derived(placed.filter(sheet => sheet.source.imageUrl || scaleChoice === 'calibrate'));
  const sharedFloor = $derived.by(() => {
    const seen = new Set<string>();
    for (const sheet of placed) {
      if (sheet.target === NEW) continue;
      if (seen.has(sheet.target)) return floorLabel(sheet.target);
      seen.add(sheet.target);
    }
    return null;
  });
  const ready = $derived(!busy && placed.length > 0 && sharedFloor === null && (!hasPdf || scaleChoice !== 'custom' || customValid));

  function floorLabel(target: string) {
    return floors.find(floor => floor.id === target)?.name ?? $t('planImport.newFloor');
  }

  $effect(() => {
    const files = $droppedPlanFiles;
    if (!files) return;
    droppedPlanFiles.set(null);
    open = true;
    untrack(() => void addFiles(files));
  });

  async function reset() {
    generation++;
    for (const source of sources) await source.pdf?.destroy().catch(() => {});
    sources = []; sheets = []; errors = []; reading = null; customScale = ''; scaleChoice = '100';
  }

  async function close() { await reset(); open = false; }

  function readDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  /** Files are read one at a time; a file that fails is reported and the rest still load. */
  async function addFiles(chosen: File[]) {
    const files = chosen.filter(file => !isMacMetadataFile(file.name));
    if (!files.length) return;
    const token = generation;
    const room = PLAN_FILE_COUNT_LIMIT - sources.length;
    const problems: string[] = files.length > room ? [$t('planImport.tooMany', { count: PLAN_FILE_COUNT_LIMIT })] : [];
    const added: Source[] = [];
    try {
      for (const file of files.slice(0, Math.max(0, room))) {
        if (file.size > PLAN_FILE_LIMIT) { problems.push($t('planImport.tooLarge', { name: file.name })); continue; }
        reading = file.name;
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const kind = sniffPlanFile(bytes);
          if (!kind) { problems.push($t('planImport.unsupported', { name: file.name })); continue; }
          if (kind.kind === 'pdf') {
            const pdf = await openPdfPlan(bytes);
            if (token !== generation) { await pdf.destroy().catch(() => {}); return; }
            added.push({ id: nextId++, name: file.name, pdf, imageUrl: null, pageCount: pdf.pageCount });
          } else {
            const imageUrl = await readDataUrl(new Blob([bytes], { type: kind.mime }));
            added.push({ id: nextId++, name: file.name, pdf: null, imageUrl, pageCount: 1 });
          }
        } catch {
          problems.push($t('planImport.unreadable', { name: file.name }));
        }
        if (token !== generation) return;
      }
    } finally {
      if (token === generation) { reading = null; errors = problems; }
    }
    if (!added.length) return;

    const firstFiles = sources.length === 0;
    const taken = new Set(sheets.map(sheet => sheet.target));
    const free = floors.filter(floor => !taken.has(floor.id)).map(floor => ({ id: floor.id, level: floor.level }));
    const targets = suggestFloorTargets(added.map(source => source.name), free, $currentProject?.activeFloorId ?? '');
    const made = added.map((source, i) => ({ id: nextId++, source, page: 1, target: targets[i] ?? SKIP, preview: null }));
    // Sheets that will be placed come first, so they are seen and previewed before the rest.
    const newSheets = [...made.filter(sheet => sheet.target !== SKIP), ...made.filter(sheet => sheet.target === SKIP)];
    sources = [...sources, ...added];
    sheets = [...sheets, ...newSheets];
    if (firstFiles) applyRememberedScale(added.some(source => source.pdf));
    for (const sheet of newSheets) await showPage(sheet.id, 1);
  }

  /** Sheets of one design share a scale, so the last one used is offered first. */
  function applyRememberedScale(withPdf: boolean) {
    if (!withPdf) { scaleChoice = 'calibrate'; return; }
    const remembered = loadDrawingScale() ?? '100';
    if ((DRAWING_SCALES as readonly number[]).includes(Number(remembered))) scaleChoice = remembered as ScaleChoice;
    else { scaleChoice = 'custom'; customScale = `1:${remembered}`; }
  }

  function updateSheet(id: number, change: Partial<Sheet>) {
    sheets = sheets.map(sheet => sheet.id === id ? { ...sheet, ...change } : sheet);
  }

  async function showPage(id: number, page: number) {
    const sheet = sheets.find(s => s.id === id);
    if (!sheet) return;
    updateSheet(id, { page, preview: null });
    const token = generation;
    try {
      const url = sheet.source.pdf ? await sheet.source.pdf.thumbnail(page) : sheet.source.imageUrl;
      if (token === generation && sheets.find(s => s.id === id)?.page === page) updateSheet(id, { preview: url });
    } catch { /* the sheet can still be placed without a preview */ }
  }

  function addPage(sheet: Sheet) {
    const pages = sheets.filter(s => s.source === sheet.source).map(s => s.page);
    const page = Array.from({ length: sheet.source.pageCount }, (_, i) => i + 1).find(n => !pages.includes(n)) ?? sheet.page;
    const taken = new Set(sheets.map(s => s.target));
    const target = floors.find(floor => !taken.has(floor.id))?.id ?? SKIP;
    const id = nextId++;
    const index = sheets.indexOf(sheet);
    sheets = [...sheets.slice(0, index + 1), { id, source: sheet.source, page, target, preview: null }, ...sheets.slice(index + 1)];
    void showPage(id, page);
  }

  async function removeSheet(sheet: Sheet) {
    sheets = sheets.filter(s => s.id !== sheet.id);
    if (sheets.some(s => s.source === sheet.source)) return;
    sources = sources.filter(source => source !== sheet.source);
    await sheet.source.pdf?.destroy().catch(() => {});
  }

  function choose(event: Event) {
    const element = event.currentTarget as HTMLInputElement;
    const files = [...(element.files ?? [])];
    element.value = '';
    if (files.length) void addFiles(files);
  }

  function drop(event: DragEvent) {
    event.preventDefault();
    const files = [...(event.dataTransfer?.files ?? [])];
    if (files.length && !busy) void addFiles(files);
  }

  /** PNG/JPEG/GIF stay as they are; WebP is re-encoded as PNG like the existing tracing import. */
  async function imageDataUrl(url: string): Promise<string> {
    if (/^data:image\/(?:png|jpeg|gif);base64,/.test(url)) return url;
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, Math.sqrt(16_000_000 / (image.naturalWidth * image.naturalHeight)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(image.naturalWidth * scale); canvas.height = Math.round(image.naturalHeight * scale);
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  }

  function newFloorName(sheet: Sheet) {
    const base = sheetBaseName(sheet.source.name);
    return sheet.source.pageCount > 1 ? `${base} (${sheet.page})` : base;
  }

  async function place() {
    if (!ready) return;
    placing = true; errors = [];
    try {
      const position = { x: get(canvasCamX), y: get(canvasCamY) };
      const ratio = scaleChoice === 'custom' ? parseDrawingScale(customScale)! : scaleChoice === 'calibrate' ? 100 : Number(scaleChoice);
      if (hasPdf && scaleChoice !== 'calibrate') saveDrawingScale(ratio);
      // Render everything first, so a failure leaves the project untouched.
      const rendered: { sheet: Sheet; background: BackgroundImage; calibrate: boolean }[] = [];
      for (const sheet of placed) {
        const base = { position: { ...position }, opacity: 0.5, rotation: 0, locked: false };
        if (sheet.source.pdf) {
          const page = await sheet.source.pdf.render(sheet.page);
          rendered.push({ sheet, calibrate: scaleChoice === 'calibrate', background: { ...base, dataUrl: page.dataUrl, scale: cmPerPixelForDrawing(ratio, page.renderScale) } });
        } else {
          rendered.push({ sheet, calibrate: true, background: { ...base, dataUrl: await imageDataUrl(sheet.source.imageUrl!), scale: 1 } });
        }
      }
      const activeBefore = get(currentProject)?.activeFloorId;
      const entries: { floorId: string; background: BackgroundImage; calibrate: boolean }[] = [];
      beginUndoGroup();
      try {
        for (const { sheet, background, calibrate } of rendered) {
          let floorId = sheet.target;
          if (floorId === NEW) {
            addFloor(newFloorName(sheet), 'empty');
            floorId = get(currentProject)!.activeFloorId;
          }
          entries.push({ floorId, background, calibrate });
        }
        setFloorBackgrounds(entries.map(({ floorId, background }) => ({ floorId, background })));
      } finally {
        endUndoGroup('Placed house design');
      }
      const calibrateOn = entries.find(entry => entry.calibrate)?.floorId;
      setActiveFloor(calibrateOn ?? (entries.some(entry => entry.floorId === activeBefore) ? activeBefore! : entries[0].floorId));
      await close();
      if (calibrateOn) {
        selectedTool.set('select');
        calibrationPoints.set([]);
        calibrationMode.set(true);
      }
    } catch {
      errors = [$t('planImport.placeFailed')];
    } finally { placing = false; }
  }
</script>

{#if open}
  <dialog use:modalDialog class="modal-overlay fixed inset-0 bg-black/50 z-50 flex items-center justify-center" aria-labelledby="plan-import-title"
    onclick={(e) => { if (e.target === e.currentTarget) close(); }} oncancel={(e) => { e.preventDefault(); close(); }}>
    <div class="bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-[520px] max-w-[calc(100vw-1rem)] max-h-[90vh] overflow-y-auto p-5 space-y-4 text-gray-700 dark:text-gray-200">
      <div class="flex items-start justify-between gap-3">
        <div>
          <h2 id="plan-import-title" class="text-lg font-bold text-gray-800 dark:text-gray-100">{$t('planImport.title')}</h2>
          <p class="text-xs text-gray-500 dark:text-gray-400">{$t('planImport.help')}</p>
        </div>
        <button onclick={close} aria-label={$t('planImport.close')} class="rounded px-2 py-1 text-gray-500 hover:bg-gray-100">✕</button>
      </div>

      <input bind:this={input} type="file" multiple accept="application/pdf,.pdf,image/png,image/jpeg,image/gif,image/webp" class="hidden"
        aria-label={$t('planImport.choose')} onchange={choose} />
      <button onclick={() => input?.click()} disabled={busy} ondragover={(e) => e.preventDefault()} ondrop={drop}
        class="w-full rounded-lg border-2 border-dashed border-blue-300 px-4 py-4 text-sm text-blue-700 hover:bg-blue-50 disabled:opacity-50">
        {sheets.length ? $t('planImport.addMore') : $t('planImport.choose')}
      </button>

      {#if reading}<p role="status" class="text-sm text-gray-500">{$t('planImport.readingFile', { name: reading })}</p>{/if}
      {#each errors as problem}<p role="alert" class="text-sm text-red-600">{problem}</p>{/each}

      {#if sheets.length}
        <ul aria-label={$t('planImport.sheets')} class="space-y-2">
          {#each sheets as sheet (sheet.id)}
            {@const floor = floors.find(f => f.id === sheet.target)}
            <li class="flex gap-3 rounded-lg border border-gray-200 p-2 dark:border-gray-600">
              {#if sheet.preview}
                <img src={sheet.preview} alt={$t('planImport.preview')} class="h-24 w-32 shrink-0 rounded border border-gray-200 bg-white object-contain" />
              {:else}
                <div class="h-24 w-32 shrink-0 rounded border border-gray-200 bg-gray-50"></div>
              {/if}
              <div class="min-w-0 flex-1 space-y-1.5">
                <div class="flex items-start justify-between gap-2">
                  <p class="truncate text-sm font-medium" title={sheet.source.name}>{sheet.source.name}</p>
                  <button onclick={() => removeSheet(sheet)} disabled={busy} aria-label={$t('planImport.remove', { name: sheet.source.name })}
                    class="rounded px-1.5 text-gray-500 hover:bg-gray-100">✕</button>
                </div>
                {#if sheet.source.pdf && sheet.source.pageCount > 1}
                  <label class="block text-xs">
                    {$t('planImport.page')}
                    <select value={sheet.page} onchange={(e) => showPage(sheet.id, Number(e.currentTarget.value))} disabled={busy}
                      class="mt-0.5 w-full rounded border border-gray-300 px-2 py-1 text-sm">
                      {#each Array.from({ length: sheet.source.pageCount }, (_, i) => i + 1) as n}
                        <option value={n}>{$t('planImport.pageOf', { page: n, count: sheet.source.pageCount })}</option>
                      {/each}
                    </select>
                  </label>
                {/if}
                <label class="block text-xs">
                  {$t('planImport.floor')}
                  <select value={sheet.target} onchange={(e) => updateSheet(sheet.id, { target: e.currentTarget.value })} disabled={busy}
                    class="mt-0.5 w-full rounded border border-gray-300 px-2 py-1 text-sm">
                    {#each floors as f}<option value={f.id}>{f.name}</option>{/each}
                    <option value={NEW}>{$t('planImport.newFloor')}</option>
                    <option value={SKIP}>{$t('planImport.skip')}</option>
                  </select>
                </label>
                {#if floor?.backgroundImage}<p class="text-xs text-amber-700">{$t('planImport.replaces')}</p>{/if}
                {#if sheet.source.pdf && sheet.source.pageCount > 1}
                  <button onclick={() => addPage(sheet)} disabled={busy} class="text-xs text-blue-700 hover:underline">+ {$t('planImport.addPage')}</button>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
        {#if sharedFloor !== null}<p role="alert" class="text-sm text-red-600">{$t('planImport.sameFloor', { floor: sharedFloor })}</p>{/if}
        {#if !placed.length}<p class="text-sm text-gray-500">{$t('planImport.nothingToPlace')}</p>{/if}

        <fieldset class="space-y-1.5">
          <legend class="text-sm font-medium">{$t('planImport.scale')}</legend>
          {#if hasPdf}
            {#each DRAWING_SCALES as ratio}
              <label class="flex items-center gap-2 text-sm"><input type="radio" bind:group={scaleChoice} value={`${ratio}`} /> 1:{ratio}</label>
            {/each}
            <label class="flex items-center gap-2 text-sm">
              <input type="radio" bind:group={scaleChoice} value="custom" /> {$t('planImport.customScale')}
              <input type="text" inputmode="numeric" bind:value={customScale} onfocus={() => scaleChoice = 'custom'} placeholder="1:75"
                aria-label={$t('planImport.customScale')} class="w-20 rounded border border-gray-300 px-2 py-0.5 text-sm" />
            </label>
            <p class="text-xs text-gray-500">{$t('planImport.scaleHelp')}</p>
          {/if}
          <label class="flex items-center gap-2 text-sm"><input type="radio" bind:group={scaleChoice} value="calibrate" /> {$t('planImport.calibrate')}</label>
          <p class="text-xs text-gray-500">{$t('planImport.calibrateHelp')}</p>
          {#if hasPdf && hasImage}<p class="text-xs text-gray-500">{$t('planImport.imagesCalibrate')}</p>{/if}
        </fieldset>
        {#if hasPdf && scaleChoice === 'custom' && customScale && !customValid}<p role="alert" class="text-xs text-red-600">{$t('planImport.badScale')}</p>{/if}
        {#if needsCalibration.length > 1}
          <p class="text-xs text-gray-500">{$t('planImport.calibrateEach', { floor: floorLabel(needsCalibration[0].target), button: $t('backgroundProperties.calibrate') })}</p>
        {/if}
      {/if}

      <div class="flex justify-end gap-2 pt-1">
        <button onclick={close} class="rounded-lg px-3 py-2 text-sm hover:bg-gray-100">{$t('planImport.cancel')}</button>
        <button onclick={place} disabled={!ready} class="rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{busy ? $t('planImport.reading') : $t('planImport.place')}</button>
      </div>
    </div>
  </dialog>
{/if}
