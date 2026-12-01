/**
 * Covel component catalog for json-render.
 *
 * These are the UI primitives available to plugin JSON specs.
 * Plugins can only use components registered here — the framework
 * controls the vocabulary, plugins compose from it.
 *
 * The Button selection feedback wires through the session store's
 * `pendingInteractionDrafts` so plugin-declared click bindings echo back
 * a visual selection marker when the user picks a choice.
 */

import type { ComponentRenderer } from "@json-render/react";
import {
  SEGMENT_TEMPLATE_COMPONENT_NAMES,
  type PluginUiComponentName,
  type SegmentTemplateComponentName,
} from "@covel/shared";
import { Reveal } from "./catalog/reveal-renderer.js";
import { GraphCanvas } from "./graph-canvas.js";
import {
  SessionMessages,
  SessionComposer,
  SessionSnapshotsButton,
} from "./catalog/session-view-renderers.js";
import {
  filterItems,
  resolvePath,
  valueToHaystack,
} from "./catalog/helpers.js";
import {
  Accordion,
  Badge,
  Card,
  CardList,
  EntryCard,
  Grid,
  Icon,
  JsonView,
  Progress,
  Row,
  Section,
  Separator,
  Stack,
  StatBar,
  TagList,
  Text,
} from "./catalog/core-renderers.js";
import { EntryList, SceneCastList } from "./catalog/character-renderers.js";
import { CharacterFieldsView } from "./catalog/character-fields-renderer.js";
import { CharacterAvatar } from "./catalog/character-avatar-renderer.js";
import { SegmentCharacterAvatar } from "./catalog/segment-template-context.js";
import {
  Button,
  FilterBar,
  Input,
  SearchInput,
  Select,
  Switch,
  Tabs,
  Textarea,
  createFilterContainer,
} from "./catalog/interactive-renderers.js";
import {
  Alert,
  FormBudget,
  FormField,
  PlayerMessage,
  Prose,
  SubmitButton,
} from "./catalog/message-form-renderers.js";
import {
  AudioPlayerCatalogComponent,
  ImageComponent,
  MediaGallery,
  JobList,
  MediaCatalogComponent,
  PortraitGallery,
  Source,
} from "./catalog/media-renderers.js";
import { CandidateList } from "./catalog/candidate-list-renderer.js";
import { Choice, ChoiceList } from "./catalog/choice-renderers.js";
import {
  AssetRenderCatalog,
  AssetTurnSidebarCatalog,
  Form,
  FormHeader,
  WorldDimensions,
} from "./catalog/session-renderers.js";

const FilterContainer = createFilterContainer((name) =>
  Object.hasOwn(covelRegistry, name) ? covelRegistry[name] : undefined,
);

/**
 * Test-only export of internal pure helpers. Not part of the public catalog.
 * Exposed so unit tests can exercise filter logic without driving React.
 */
export const __filterContainerInternals = {
  resolvePath,
  valueToHaystack,
  filterItems,
};

// Null-prototype so a spec-supplied component name can never resolve through
// `Object.prototype`. json-render looks components up as `registry[type]`, so a
// plain object literal would answer `"constructor"` with `Object` — React then
// calls it, gets the props object back, and throws "Objects are not valid as a
// React child". `"toString"` renders junk text the same way.
const covelComponents = {
  // Layout
  Reveal,
  Stack,
  Row,
  Grid,
  Separator,
  // Display
  Text,
  Badge,
  Icon,
  TagList,
  Source,
  CandidateList,
  Image: ImageComponent,
  Media: MediaCatalogComponent,
  AudioPlayer: AudioPlayerCatalogComponent,
  MediaGallery,
  JobList,
  PortraitGallery,
  // Data
  Card,
  CardList,
  EntryCard,
  StatBar,
  Progress,
  Accordion,
  Section,
  JsonView,
  EntryList,
  SceneCastList,
  SessionMessages,
  SessionComposer,
  SessionSnapshotsButton,
  CharacterFieldsView,
  CharacterAvatar,
  // Interactive
  Button,
  ChoiceList,
  Choice,
  Input,
  Textarea,
  SearchInput,
  Select,
  Switch,
  FilterBar,
  Tabs,
  FilterContainer,
  // Form
  Form,
  FormHeader,
  FormBudget,
  FormField,
  SubmitButton,
  // Message (chat area)
  Prose,
  PlayerMessage,
  Alert,
  // Visualization
  GraphCanvas,
  WorldDimensions,
  // Multimodal (P0-b — SPEC §5.7)
  AssetRender: AssetRenderCatalog,
  AssetTurnSidebar: AssetTurnSidebarCatalog,
} satisfies Record<PluginUiComponentName, ComponentRenderer>;

export const covelRegistry: Record<string, ComponentRenderer> = Object.assign(
  Object.create(null) as Record<string, ComponentRenderer>,
  covelComponents,
);

/**
 * Media renderers accept a `sessionId` prop that reads another session's
 * media. A segment template draws inside the current session only.
 */
function inCurrentSession(Inner: ComponentRenderer): ComponentRenderer {
  const Scoped: ComponentRenderer = (props) => {
    const scoped: Record<string, unknown> = { ...props.element.props };
    delete scoped.sessionId;
    return <Inner {...props} element={{ ...props.element, props: scoped }} />;
  };
  return Scoped;
}

const SESSION_MEDIA = new Set<SegmentTemplateComponentName>([
  "Image",
  "Media",
  "AudioPlayer",
]);

/**
 * The registry segment templates render with: only the display components
 * that validation allows (`SEGMENT_TEMPLATE_COMPONENT_NAMES`). Any other
 * component in a template renders nothing, so a template that slipped past
 * validation still cannot send a message, call a runtime or read session
 * data.
 */
export const segmentTemplateRegistry: Record<string, ComponentRenderer> =
  Object.assign(
    Object.create(null) as Record<string, ComponentRenderer>,
    Object.fromEntries(
      SEGMENT_TEMPLATE_COMPONENT_NAMES.map((name) => [
        name,
        name === "CharacterAvatar"
          ? SegmentCharacterAvatar
          : SESSION_MEDIA.has(name)
            ? inCurrentSession(covelComponents[name])
            : covelComponents[name],
      ]),
    ),
  );
