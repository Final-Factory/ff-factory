import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fontAtlasNoise, noiseFiles } from './editorNoise.ts';
import { tmpFont } from './tmpFontFixture.ts';

/** A `git diff -U0` of one modified file, its hunks given as [removed lines, added lines]. */
function diff(file: string, ...hunks: [string[], string[]][]): string {
  const body = hunks.map(([r, a], i) => [`@@ -${i * 10 + 3},${r.length} +${i * 10 + 3},${a.length} @@ Material:`, ...r.map((l) => `-${l}`), ...a.map((l) => `+${l}`)].join('\n'));
  return [`diff --git a/${file} b/${file}`, 'index 102416d28d..14e1e4cf72 100644', `--- a/${file}`, `+++ b/${file}`, ...body].join('\n') + '\n';
}

// The hunks of auto-save commits e0eefbfd47 (w2777) and a7187a019f (w2198) in the game repo, as git wrote them.
const FLIP: [string[], string[]] = [['  m_ObjectHideFlags: 0'], ['  m_ObjectHideFlags: 32']];
const LASER = diff(
  'Assets/Art/Materials/MapMaterials/LaserMapMaterial.mat',
  FLIP,
  [['  m_LightmapFlags: 3'], ['  m_LightmapFlags: 7']],
  [['    - _Color: {r: 0.72156864, g: 0.3529412, b: 0.15686275, a: 1}'], ['    - _XRMotionVectorsPass: 1', '    - _Color: {r: 0.72156864, g: 0.35294116, b: 0.1568627, a: 1}']],
);
const DYSON = diff('Assets/Art/Content/DysonBot/DysonBotMapMaterial.mat', FLIP, [['  disabledShaderPasses:', '  - MOTIONVECTORS'], ['  disabledShaderPasses: []']]);
const PINK = diff('Assets/Art/Content/SingularityLance/LancePink.mat', FLIP, [['  m_ValidKeywords:', '  - _EMISSION'], ['  m_ValidKeywords: []']]);
const FLEET = diff('Assets/Art/Materials/MapMaterials/FleetShipMapMaterial.mat', FLIP, [[], ['    - _AddPrecomputedVelocity: 0']], [['    - _Color: {r: 0.1803922, g: 0.4784314, b: 0.4078431, a: 1}'], ['    - _XRMotionVectorsPass: 1', '    - _Color: {r: 0.18039218, g: 0.47843134, b: 0.40784308, a: 1}']]);
const CORE = diff('Assets/Art/Materials/MapMaterials/PlayerMapCore.mat', [['  m_CustomRenderQueue: 3041'], ['  m_CustomRenderQueue: 2000']], [[], ['    - _XRMotionVectorsPass: 1']]);
const BEAM = diff('Assets/Resources/Vfx/VfxBeam_Mining.mat', [['    - _BeamTime: 112.963974'], ['    - _BeamTime: 25.356186']]);
const BIONIC = diff(
  'Assets/ExternalAssets/_BionicStructures/Materials/BionicStructures4.mat',
  [['  m_ValidKeywords: []'], ['  m_ValidKeywords:', '  - _EMISSION']],
  [[], ['    - unity_Lightmaps:', '        m_Texture: {fileID: 0}', '        m_Scale: {x: 1, y: 1}', '        m_Offset: {x: 0, y: 0}', '    - unity_ShadowMasks:', '        m_Texture: {fileID: 0}', '        m_Scale: {x: 1, y: 1}', '        m_Offset: {x: 0, y: 0}']],
  [[], ['    - _AlphaToMask: 0', '    - _BlendModePreserveSpecular: 1', '    - _DstBlendAlpha: 0', '    - _SrcBlendAlpha: 1']],
);

test('w2782 editor noise: the materials the editor re-serialized in play mode are noise, every kind seen in past auto-saves', () => {
  for (const d of [LASER, DYSON, PINK, FLEET, CORE, BEAM, BIONIC]) assert.equal(noiseFiles(d).length, 1, d);
  assert.deepEqual(noiseFiles(LASER + DYSON), ['Assets/Art/Materials/MapMaterials/LaserMapMaterial.mat', 'Assets/Art/Content/DysonBot/DysonBotMapMaterial.mat']);
  // Windows line ends and a path with a space (git ends its +++ line with a tab then).
  assert.equal(noiseFiles(DYSON.replace(/\n/g, '\r\n')).length, 1);
  assert.deepEqual(noiseFiles(diff('Assets/Art/Content/AtomicPrinter/AtomicPrinterEffectMaterial 1.mat', FLIP).replace('+++ b/Assets/Art/Content/AtomicPrinter/AtomicPrinterEffectMaterial 1.mat', '$&\t')), ['Assets/Art/Content/AtomicPrinter/AtomicPrinterEffectMaterial 1.mat']);
});

test('w2782 editor noise: a change a person made is kept, alone or beside the noise', () => {
  // A colour changed on purpose (more than float32 re-rounding), alone and with the HideFlags flip.
  const colour: [string[], string[]] = [['    - _Color: {r: 0.72156864, g: 0.3529412, b: 0.15686275, a: 1}'], ['    - _Color: {r: 0.8, g: 0.3529412, b: 0.15686275, a: 1}']];
  assert.deepEqual(noiseFiles(diff('A.mat', colour)), []);
  assert.deepEqual(noiseFiles(diff('A.mat', FLIP, colour)), []);
  // Noise plus a new texture, a property set to a value URP would not write, a keyword other than _EMISSION.
  assert.deepEqual(noiseFiles(diff('A.mat', FLIP, [['        m_Texture: {fileID: 0}'], ['        m_Texture: {fileID: 2800000, guid: 0123, type: 3}']])), []);
  assert.deepEqual(noiseFiles(diff('A.mat', FLIP, [[], ['    - _XRMotionVectorsPass: 0']])), []);
  assert.deepEqual(noiseFiles(diff('A.mat', FLIP, [['  m_ValidKeywords: []'], ['  m_ValidKeywords:', '  - _NORMALMAP']])), []);
  // A lightmap flag other than EmissiveIsBlack, a render queue moved anywhere but back to 2000, a shader pass disabled.
  assert.deepEqual(noiseFiles(diff('A.mat', [['  m_LightmapFlags: 3'], ['  m_LightmapFlags: 1']])), []);
  assert.deepEqual(noiseFiles(diff('A.mat', [['  m_CustomRenderQueue: 2000'], ['  m_CustomRenderQueue: 3000']])), []);
  assert.deepEqual(noiseFiles(diff('A.mat', [['  disabledShaderPasses: []'], ['  disabledShaderPasses:', '  - MOTIONVECTORS']])), []);
  // HideFlags put back to 0 (a revert of the noise) is the person's, and so is a flip to another value.
  assert.deepEqual(noiseFiles(diff('A.mat', [['  m_ObjectHideFlags: 32'], ['  m_ObjectHideFlags: 0']])), []);
  assert.deepEqual(noiseFiles(diff('A.mat', [['  m_ObjectHideFlags: 0'], ['  m_ObjectHideFlags: 52']])), []);
  // Only modified .mat files: another type, a new or a deleted material is never noise.
  assert.deepEqual(noiseFiles(diff('Assets/Mesh.asset', FLIP)), []);
  assert.deepEqual(noiseFiles(diff('A.mat', FLIP).replace('index ', 'new file mode 100644\nindex ')), []);
  assert.deepEqual(noiseFiles(diff('A.mat', FLIP).replace('index ', 'deleted file mode 100644\nindex ')), []);
  // Mode changed only (no hunk).
  assert.deepEqual(noiseFiles('diff --git a/A.mat b/A.mat\nold mode 100644\nnew mode 100755\n'), []);
});

test('w5067 font atlas: a dynamic TMP font asset whose atlas only grew is editor noise', () => {
  const head = tmpFont({ pairs: 2 });
  // As 6d6488f046 committed LiberationSans SDF - Fallback.asset onto PR #4137: kerning pairs added, nothing else.
  assert.equal(fontAtlasNoise(head, tmpFont({ pairs: 40 })), true, 'kerning records added');
  // As NotoSansJP's saves (b15f321abe): glyphs, characters, glyph rects and atlas pixels.
  assert.equal(fontAtlasNoise(head, tmpFont({ pairs: 2, glyphs: 5, pixels: 'ff00ff00' })), true, 'glyphs and pixels added');
  // CRLF on a Windows checkout reads the same.
  assert.equal(fontAtlasNoise(head, tmpFont({ pairs: 40 }).replaceAll('\n', '\r\n')), true, 'line endings do not matter');
});

test('w5067 font atlas: any other change, a static font, or no change is not noise', () => {
  const head = tmpFont({ pairs: 2 });
  assert.equal(fontAtlasNoise(head, head), false, 'no change');
  assert.equal(fontAtlasNoise(head, tmpFont({ pairs: 40, face: 72 })), false, 'the face changed beside the atlas');
  assert.equal(fontAtlasNoise(head, tmpFont({ pairs: 2, mode: 0 })), false, 'the population mode changed');
  assert.equal(fontAtlasNoise(tmpFont({ mode: 0 }), tmpFont({ mode: 0, glyphs: 3 })), false, 'a static font asset: its glyphs are a person\'s');
  assert.equal(fontAtlasNoise(head, head.replace('_TextureHeight: 512', '_TextureHeight: 1024')), false, 'a material property');
  assert.equal(fontAtlasNoise(head, `${head}--- !u!28 &99\nTexture2D:\n  m_Name: Atlas 2\n`), false, 'a second atlas texture added');
  assert.equal(fontAtlasNoise('%YAML 1.1\n--- !u!21 &1\nMaterial:\n  m_Name: M\n', '%YAML 1.1\n--- !u!21 &1\nMaterial:\n  m_Name: N\n'), false, 'not a font asset');
});

// Exact appended URP AssetVersion block from e088ee96a0 (w9786 / PR #4793, CircuitModule2ConnectorItemCircuitModuleMaterialGlow.mat).
const URP_ASSET_VERSION_LINES = [
  '--- !u!114 &3802068765536429219',
  'MonoBehaviour:',
  '  m_ObjectHideFlags: 11',
  '  m_CorrespondingSourceObject: {fileID: 0}',
  '  m_PrefabInstance: {fileID: 0}',
  '  m_PrefabAsset: {fileID: 0}',
  '  m_GameObject: {fileID: 0}',
  '  m_Enabled: 1',
  '  m_EditorHideFlags: 0',
  '  m_Script: {fileID: 11500000, guid: d0353a89b1f911e48b9e16bdc9f2e058, type: 3}',
  '  m_Name: ',
  '  m_EditorClassIdentifier: Unity.RenderPipelines.Universal.Editor::UnityEditor.Rendering.Universal.AssetVersion',
  '  version: 10',
];

test('w10063 editor noise: appended URP AssetVersion block in .mat and URPProjectSettings.asset rewrites are noise', () => {
  const matFile = 'Assets/Art/Models/ConnectorItems/CircuitModule2ConnectorItemCircuitModuleMaterialGlow.mat';
  const matDiff = diff(matFile, [[], URP_ASSET_VERSION_LINES]);
  assert.deepEqual(noiseFiles(matDiff), [matFile], 'appended URP AssetVersion block alone is noise');
  assert.deepEqual(noiseFiles(diff(matFile, FLIP, [[], URP_ASSET_VERSION_LINES])), [matFile], 'AssetVersion combined with other .mat noise is noise');
  // Real change alongside AssetVersion, or a MonoBehaviour with a different script GUID, is kept.
  assert.deepEqual(
    noiseFiles(diff(matFile, [['    - _Color: {r: 1, g: 0, b: 0, a: 1}'], ['    - _Color: {r: 0, g: 1, b: 0, a: 1}']], [[], URP_ASSET_VERSION_LINES])),
    [],
    'real material change beside AssetVersion is not noise',
  );
  const otherMono = URP_ASSET_VERSION_LINES.map((l) => l.replace('d0353a89b1f911e48b9e16bdc9f2e058', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'));
  assert.deepEqual(noiseFiles(diff(matFile, [[], otherMono])), [], 'unknown MonoBehaviour script GUID is not noise');
  assert.deepEqual(noiseFiles(diff(matFile, [URP_ASSET_VERSION_LINES, []])), [], 'removing AssetVersion (a revert) is not noise');

  // ProjectSettings/URPProjectSettings.asset: e088ee96a0 added m_ProjectSettingFolderPath: URPDefaultResources.
  const urpSettings = 'ProjectSettings/URPProjectSettings.asset';
  assert.deepEqual(noiseFiles(diff(urpSettings, [[], ['  m_ProjectSettingFolderPath: URPDefaultResources']])), [urpSettings]);
  assert.deepEqual(
    noiseFiles(
      diff(
        urpSettings,
        [['  m_EditorClassIdentifier: '], ['  m_EditorClassIdentifier: Unity.RenderPipelines.Universal.Editor::UnityEditor.Rendering.Universal.URPProjectSettings']],
        [[], ['  m_ProjectSettingFolderPath: URPDefaultResources']],
      ),
    ),
    [urpSettings],
  );
  // Empty m_ProjectSettingFolderPath filled with URPDefaultResources is also noise; overwriting a non-empty folder is kept.
  assert.deepEqual(
    noiseFiles(diff(urpSettings, [['  m_ProjectSettingFolderPath: '], ['  m_ProjectSettingFolderPath: URPDefaultResources']])),
    [urpSettings],
  );
  assert.deepEqual(
    noiseFiles(diff(urpSettings, [['  m_ProjectSettingFolderPath: CustomResources'], ['  m_ProjectSettingFolderPath: URPDefaultResources']])),
    [],
  );
  // Real changes to URPProjectSettings.asset (e.g. a Unity upgrade bumping m_LastMaterialVersion or a custom folder) are kept.
  assert.deepEqual(noiseFiles(diff(urpSettings, [['  m_LastMaterialVersion: 10'], ['  m_LastMaterialVersion: 11']])), []);
  assert.deepEqual(noiseFiles(diff(urpSettings, [[], ['  m_ProjectSettingFolderPath: CustomResources']])), []);
  assert.deepEqual(noiseFiles(diff('Assets/Other.asset', [[], ['  m_ProjectSettingFolderPath: URPDefaultResources']])), []);
});
