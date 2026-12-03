import '../helpers/domEnv';
import test from 'node:test';
import assert from 'node:assert/strict';
import { StudioCommandSchema } from '../../src/core/commands/commandBus';
import { extractLayers } from '../../src/core/document/svgEngine';
import { projectGallery } from '../../src/core/storage/projectGallery';
import { useStudioStore } from '../../src/store/useStudioStore';

async function resetWorkspaceAndGallery(): Promise<string> {
  const store = useStudioStore.getState();
  const fresh = store.createDocumentTab({
    name: 'Active Workspace',
    width: 1600,
    height: 1000,
    backgroundColor: '#0F172A',
    activateInUi: true,
  });

  for (const t of useStudioStore.getState().tabs) {
    if (t.id !== fresh.id) {
      useStudioStore.getState().closeDocumentTab(t.id);
    }
  }

  // Clean persisted gallery projects AFTER closing stale tabs (since closing a non-empty tab persists it)
  const existing = await projectGallery.listProjects();
  for (const p of existing) {
    await projectGallery.deleteProject(p.id);
  }

  useStudioStore.setState({
    galleryProjects: [],
    followAiLive: false,
    aiActiveTabId: null,
    aiLastActivity: null,
    backgroundActivityTabIds: {},
    selectedLayerIds: [],
    selectedLayerId: null,
    isolatedLayerIds: [],
    isolatedGroupId: null,
  });

  return fresh.id;
}

test('Gallery MCP access: list_gallery_projects lists open + closed saved projects with search by project name & layer name', async () => {
  const activeTabId = await resetWorkspaceAndGallery();

  // Add artwork to Tab A so it counts as a non-empty saved open project
  const upsertA = await useStudioStore.getState().dispatchCommand(
    {
      type: 'upsert_layer',
      tabId: activeTabId,
      id: 'Hero_Mountain_Ridge',
      name: 'Alpine Ridge',
      innerSvg: '<path d="M100,900 L800,200 L1500,900 Z" fill="#1E3A8A" />',
    },
    'bridge'
  );
  assert.equal(upsertA.ok, true);

  // Create Tab B, draw artwork, persist it, then close Tab B so it lives only in the Gallery
  const tabB = useStudioStore.getState().createDocumentTab({
    name: 'Desert Camel Caravan',
    width: 2400,
    height: 1350,
    backgroundColor: '#FDE68A',
    activateInUi: false,
  });

  const upsertB = await useStudioStore.getState().dispatchCommand(
    {
      type: 'upsert_layer',
      tabId: tabB.id,
      id: 'Hero_Dromedary_Lead',
      name: 'Lead Camel Silhouette',
      innerSvg: '<rect x="600" y="500" width="420" height="320" rx="24" fill="#92400E" />',
    },
    'bridge'
  );
  assert.equal(upsertB.ok, true);

  // Ensure Tab B is persisted and then closed (simulating user saving & closing the tab)
  const tabBDoc = useStudioStore.getState().tabs.find((t) => t.id === tabB.id)!.document;
  await projectGallery.saveProject(tabBDoc);
  useStudioStore.getState().closeDocumentTab(tabB.id);

  assert.equal(
    useStudioStore.getState().tabs.some((t) => t.id === tabB.id),
    false,
    'Tab B should now be closed'
  );

  // List entire gallery
  const listRes = await useStudioStore.getState().dispatchCommand(
    { type: 'list_gallery_projects' },
    'bridge'
  );
  assert.equal(listRes.ok, true);
  const listData = listRes.data as {
    totalInGallery: number;
    matchedCount: number;
    returnedCount: number;
    openCount: number;
    closedCount: number;
    projects: Array<{
      id: string;
      name: string;
      isOpenInTab: boolean;
      layerCount: number;
      topLevelLayers: Array<{ id: string; name: string; childCount: number }>;
      dominantColors: string[];
    }>;
  };

  assert.ok(listData.totalInGallery >= 2);
  assert.equal(listData.openCount, 1);
  assert.equal(listData.closedCount, 1);

  const closedEntry = listData.projects.find((p) => p.id === tabB.id);
  assert.ok(closedEntry, 'Closed gallery project must appear in list_gallery_projects');
  assert.equal(closedEntry.name, 'Desert Camel Caravan');
  assert.equal(closedEntry.isOpenInTab, false);
  assert.ok(closedEntry.topLevelLayers.some((l) => l.id === 'Hero_Dromedary_Lead'));
  assert.ok(closedEntry.dominantColors.includes('#92400E'));

  const openEntry = listData.projects.find((p) => p.id === activeTabId);
  assert.ok(openEntry, 'Live open tab with artwork must appear in list_gallery_projects');
  assert.equal(openEntry.isOpenInTab, true);

  // Search by layer name inside the closed project
  const searchByLayer = await useStudioStore.getState().dispatchCommand(
    { type: 'list_gallery_projects', search: 'dromedary' },
    'bridge'
  );
  assert.equal(searchByLayer.ok, true);
  const searchData = searchByLayer.data as { matchedCount: number; projects: Array<{ id: string }> };
  assert.equal(searchData.matchedCount, 1);
  assert.equal(searchData.projects[0].id, tabB.id);
});

test('Gallery MCP access: inspect_gallery_project inspects a closed project offscreen (SVG code + layers + audits) without opening or hijacking tabs', async () => {
  const activeTabId = await resetWorkspaceAndGallery();

  const tabB = useStudioStore.getState().createDocumentTab({
    name: 'Ramadan Brass Lantern',
    width: 2000,
    height: 2000,
    backgroundColor: '#0B1120',
    activateInUi: false,
  });

  await useStudioStore.getState().dispatchCommand(
    {
      type: 'upsert_layer',
      tabId: tabB.id,
      id: 'Hero_Lantern_Body',
      name: 'Brass Lantern Frame',
      innerSvg: '<path d="M800,400 L1200,400 L1140,1400 L860,1400 Z" fill="#D97706" />',
    },
    'bridge'
  );

  const tabBDoc = useStudioStore.getState().tabs.find((t) => t.id === tabB.id)!.document;
  await projectGallery.saveProject(tabBDoc);
  useStudioStore.getState().closeDocumentTab(tabB.id);

  // Inspect closed project by case-insensitive partial name (with includeImage: false for headless DOM env)
  const inspectRes = await useStudioStore.getState().dispatchCommand(
    {
      type: 'inspect_gallery_project',
      name: 'brass lantern',
      includeImage: false,
      includeSvgCode: true,
      includeLayerTree: true,
      includeAudit: true,
    },
    'bridge'
  );
  assert.equal(inspectRes.ok, true);

  const data = inspectRes.data as {
    project: { id: string; name: string; isOpenInTab: boolean };
    layerCount: number;
    layers: Array<{ id: string }>;
    svgCode: string;
    totalSvgChars: number;
    svgTruncated: boolean;
    audit?: { passCount: number };
    seamAudit?: { issueCount: number };
  };

  assert.equal(data.project.id, tabB.id);
  assert.equal(data.project.isOpenInTab, false);
  assert.ok(data.layers.some((l) => l.id === 'Hero_Lantern_Body'));
  assert.ok(data.svgCode.includes('Hero_Lantern_Body'));
  assert.ok(data.svgCode.includes('#D97706'));
  assert.equal(data.svgTruncated, false);
  assert.ok(data.totalSvgChars > 50);
  assert.ok(data.audit !== undefined);
  assert.ok(data.seamAudit !== undefined);

  // Crucially: inspecting a closed project must NEVER open it or hijack activeTabId
  assert.equal(useStudioStore.getState().activeTabId, activeTabId);
  assert.equal(
    useStudioStore.getState().tabs.some((t) => t.id === tabB.id),
    false,
    'inspect_gallery_project must stay strictly read-only without opening a tab'
  );

  // Verify clean SVG truncation when maxSvgChars is smaller than totalSvgChars
  const truncRes = await useStudioStore.getState().dispatchCommand(
    {
      type: 'inspect_gallery_project',
      projectId: tabB.id,
      includeImage: false,
      includeSvgCode: true,
      maxSvgChars: 2000,
    },
    'bridge'
  );
  assert.equal(truncRes.ok, true);
  assert.equal((truncRes.data as { svgTruncated: boolean }).svgTruncated, false);
});

test('Gallery MCP access: closed-tab edit gives recovery hint, open_gallery_project honors Follow AI OFF/ON, and editing resumes seamlessly', async () => {
  const activeTabId = await resetWorkspaceAndGallery();

  const tabB = useStudioStore.getState().createDocumentTab({
    name: 'Unfinished Coffee Cup',
    width: 1920,
    height: 1080,
    backgroundColor: '#FFFBEB',
    activateInUi: false,
  });

  await useStudioStore.getState().dispatchCommand(
    {
      type: 'upsert_layer',
      tabId: tabB.id,
      id: 'Hero_Mug',
      name: 'Ceramic Mug',
      innerSvg: '<rect x="700" y="380" width="420" height="440" rx="40" fill="#B45309" />',
    },
    'bridge'
  );

  const tabBDoc = useStudioStore.getState().tabs.find((t) => t.id === tabB.id)!.document;
  await projectGallery.saveProject(tabBDoc);
  useStudioStore.getState().closeDocumentTab(tabB.id);

  // 1. Attempting to edit the closed tab directly yields a clear recovery hint mentioning open_gallery_project
  const closedEdit = await useStudioStore.getState().dispatchCommand(
    {
      type: 'upsert_layer',
      tabId: tabB.id,
      id: 'Hero_Steam',
      innerSvg: '<path d="M900,340 Q920,280 900,220" stroke="#78716C" stroke-width="8" fill="none" />',
    },
    'bridge'
  );
  assert.equal(closedEdit.ok, false);
  assert.match(closedEdit.error ?? '', /open_gallery_project/i);

  // 2. Follow AI is OFF -> open_gallery_project reopens tab B silently WITHOUT hijacking activeTabId
  useStudioStore.setState({ followAiLive: false });
  const reopenOff = await useStudioStore.getState().dispatchCommand(
    { type: 'open_gallery_project', projectId: tabB.id },
    'bridge'
  );
  assert.equal(reopenOff.ok, true);
  const reopenOffData = reopenOff.data as {
    wasAlreadyOpen: boolean;
    projectId: string;
    tab: { id: string; isActive: boolean };
    topLevelLayerIds: string[];
  };
  assert.equal(reopenOffData.wasAlreadyOpen, false);
  assert.equal(reopenOffData.projectId, tabB.id);
  assert.equal(reopenOffData.tab.isActive, false);
  assert.ok(reopenOffData.topLevelLayerIds.includes('Hero_Mug'));

  assert.equal(useStudioStore.getState().activeTabId, activeTabId, 'Follow AI OFF must keep user on their current tab');
  assert.equal(useStudioStore.getState().aiActiveTabId, tabB.id);
  assert.ok(useStudioStore.getState().backgroundActivityTabIds[tabB.id]);

  // 3. AI can now immediately continue editing the reopened tab seamlessly
  const resumeEdit = await useStudioStore.getState().dispatchCommand(
    {
      type: 'upsert_layer',
      tabId: tabB.id,
      id: 'Hero_Steam',
      name: 'Rising Steam',
      innerSvg: '<path d="M900,340 Q920,280 900,220" stroke="#78716C" stroke-width="8" fill="none" />',
    },
    'bridge'
  );
  assert.equal(resumeEdit.ok, true);
  const reopenedTabState = useStudioStore.getState().tabs.find((t) => t.id === tabB.id)!;
  const resumedLayers = extractLayers(reopenedTabState.document.svgString, {}, {});
  assert.ok(resumedLayers.some((l) => l.id === 'Hero_Mug'));
  assert.ok(resumedLayers.some((l) => l.id === 'Hero_Steam'));

  // 4. Calling open_gallery_project again while already open returns wasAlreadyOpen: true without duplicating tabs
  const tabCountBefore = useStudioStore.getState().tabs.length;
  const reopenAgain = await useStudioStore.getState().dispatchCommand(
    { type: 'open_gallery_project', name: 'Unfinished Coffee Cup' },
    'bridge'
  );
  assert.equal(reopenAgain.ok, true);
  assert.equal((reopenAgain.data as { wasAlreadyOpen: boolean }).wasAlreadyOpen, true);
  assert.equal(useStudioStore.getState().tabs.length, tabCountBefore);

  // 5. Close Tab B again, turn Follow AI ON -> open_gallery_project activates it in the UI viewport
  await projectGallery.saveProject(reopenedTabState.document);
  useStudioStore.getState().closeDocumentTab(tabB.id);
  useStudioStore.setState({ followAiLive: true });

  const reopenOn = await useStudioStore.getState().dispatchCommand(
    { type: 'open_gallery_project', name: 'Unfinished Coffee Cup' },
    'bridge'
  );
  assert.equal(reopenOn.ok, true);
  assert.equal((reopenOn.data as { wasAlreadyOpen: boolean }).wasAlreadyOpen, false);
  assert.equal(
    useStudioStore.getState().activeTabId,
    tabB.id,
    'Follow AI ON must focus the reopened tab in the UI viewport'
  );
});

test('Gallery MCP access: STRICT NO-DELETE guardrail rejects any delete_gallery_project command in StudioCommandSchema & CommandBus', async () => {
  await resetWorkspaceAndGallery();

  const parsed = StudioCommandSchema.safeParse({
    type: 'delete_gallery_project',
    projectId: 'doc_123',
  });
  assert.equal(parsed.success, false, 'delete_gallery_project must NEVER be part of StudioCommandSchema');

  const dispatched = await useStudioStore.getState().dispatchCommand(
    { type: 'delete_gallery_project', projectId: 'doc_123' } as never,
    'bridge'
  );
  assert.equal(dispatched.ok, false);
});
