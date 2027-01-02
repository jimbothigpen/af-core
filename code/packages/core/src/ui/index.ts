/**
 * `@agent-fabric/core/ui` — shared React chrome and the unified suite icon system
 * (docs/ARCHITECTURE.md §2.8).
 */

export { cx } from './cx.js';

export { SearchField, useSearchParam } from './search-field.js';
export type { SearchFieldProps } from './search-field.js';

export { ThemeProvider, useTheme } from './theme-provider.js';
export type { ResolvedTheme, ThemeContextValue, ThemeMode, ThemeProviderProps } from './theme-provider.js';

export { ThemeToggleButton } from './theme-toggle.js';
export { PreferencesPanel } from './preferences-panel.js';
export type { PreferencesPanelProps } from './preferences-panel.js';
export { preferencesApi } from './preferencesApi.js';
export type { PreferencesApi } from './preferencesApi.js';
export type { ThemeToggleButtonProps } from './theme-toggle.js';

export { Toaster, dismissToast, toast } from './toaster.js';
export type { ToastItem, ToastOptions, ToastVariant } from './toaster.js';

export { StatusPill } from './status-pill.js';
export type { StatusPillProps } from './status-pill.js';

export { Dialog, SecretOnceDialog } from './dialog.js';
export type { DialogProps, SecretOnceDialogProps } from './dialog.js';

export { ConfirmDialog } from './confirm-dialog.js';
export type { ConfirmDialogProps } from './confirm-dialog.js';

export { AppShell, MobileNav, Sidebar } from './app-shell.js';
export type { AppShellProps, MobileNavProps, NavItem, SidebarProps } from './app-shell.js';

export { SuiteShell, useSuiteSession } from './suite-shell.js';
export type {
  SuiteHealthData,
  SuiteServiceMeta,
  SuiteSessionState,
  SuiteShellProps,
  SuiteUser,
} from './suite-shell.js';

export { userLabel } from './user-label.js';
export type { UserLabelFields, UserLabelInput } from './user-label.js';

export {
  Button,
  Card,
  DataTable,
  EmptyState,
  FormField,
  Input,
  PageHeader,
  PageLayout,
  RequestState,
  Section,
  Select,
  Switch,
  Tabs,
  Textarea,
  Toolbar,
} from './primitives.js';
export type {
  ButtonProps,
  ButtonSize,
  ButtonVariant,
  CardProps,
  DataTableColumn,
  DataTableProps,
  DataTableSort,
  DataTableSortDirection,
  EmptyStateProps,
  FormFieldProps,
  InputProps,
  PageHeaderProps,
  PageLayoutProps,
  RequestStateKind,
  RequestStateProps,
  SectionProps,
  SelectOption,
  SelectProps,
  SwitchProps,
  TabItem,
  TabsProps,
  TextareaProps,
  ToolbarProps,
} from './primitives.js';

export { AuthGate, useSession } from './auth-gate.js';
export type { AuthCapabilities, AuthGateProps, AuthSessionUser, SessionContextValue } from './auth-gate.js';

export { LoginScreen } from './login-screen.js';
export type { LoginScreenProps } from './login-screen.js';

export { LoginPage, loginErrorMessage } from './login-page.js';
export type { LoginPageProps } from './login-page.js';

export { OAuthConsentView } from './oauth-consent.js';
export type { OAuthConsentScope, OAuthConsentViewProps } from './oauth-consent.js';

export { AuthenticationSection, LocalUsersPanel } from './local-users-panel.js';
export type {
  AuthenticationSectionProps,
  ChangeOwnPasswordPayload,
  CreateLocalUserPayload,
  LocalUserListItem,
  LocalUserUiRole,
  LocalUsersPanelProps,
  ResetLocalUserPasswordPayload,
  UpdateLocalUserPayload,
} from './local-users-panel.js';

export { UsersView } from './users-view.js';

export { SettingsPage, standardSettingsSections } from './settings-page.js';
export type {
  SettingsPageProps,
  SettingsSection,
  SettingsSectionContext,
  StandardSettingsPart,
  RequiredSettingsPart,
  SettingsSectionException,
  StandardSettingsSectionsInput,
} from './settings-page.js';

export { InfrastructurePanel } from './infrastructure-panel.js';
export type { InfrastructurePanelProps } from './infrastructure-panel.js';
export { infraSettingsApi } from './infraSettingsApi.js';
export type { InfraSettingsApi, InfraSettingsSnapshot, InfraTarget, InfraTestResult } from './infraSettingsApi.js';

export { providersApi, modelRolesApi } from './modelApis.js';
export { mcpServersApi } from './mcpServersApi.js';
export { settingsApi } from './settingsApi.js';
export type { SettingsApi } from './settingsApi.js';
export { GeneralSettingsPanel } from './general-settings-panel.js';
export type { GeneralSettingsPanelProps } from './general-settings-panel.js';
export type { SettingSource, SettingsFieldItem, SettingsPayload, SettingsUpdatePayload } from '../config/settingsRoutes.js';
export { ProvidersPanel } from './providers-panel.js';
export type { ProviderListItem, ProviderModelType, ProviderTypeDefinition, ProvidersPanelApi, ProvidersPanelProps } from './providers-panel.js';

export { FieldRenderer } from './field-renderer.js';
export type {
  FieldRendererFieldOverride,
  FieldRendererFieldType,
  FieldRendererProps,
  FieldRendererTestResult,
} from './field-renderer.js';

export { AssistantPage } from './assistant-page.js';
export type { AssistantPageProps } from './assistant-page.js';
export { AgentsPanel } from './agents-panel.js';
export type { AgentsPanelProps } from './agents-panel.js';
export { agentsApi } from './agentsApi.js';
export type { AgentsApi } from './agentsApi.js';
export { isAdminSession } from './is-admin.js';

export { AssistantChat, initialAssistantChatState, readAgentSse, reduceAssistantChat } from './assistant-chat.js';
export type {
  AssistantChatProps,
  AssistantChatState,
  AssistantChatTransport,
  AssistantActionDecision,
  AssistantToolActivity,
} from './assistant-chat.js';

export {
  GenerativeWidgetRegistry,
  GenerativeWidgetView,
  createGenerativeWidgetRegistry,
  getDefaultGenerativeWidgetRegistry,
  isGenerativeWidget,
  parseGenerativeWidgets,
} from './generative-widget-registry.js';
export type {
  CardWidget,
  ChartDatum,
  ChartWidget,
  ConfirmWidget,
  FormField as GenerativeFormField,
  FormWidget,
  GenerativeWidget,
  GenerativeWidgetAction,
  GenerativeWidgetContext,
  GenerativeWidgetKind,
  GenerativeWidgetRenderer,
  GenerativeWidgetViewProps,
  InvalidGenerativeWidget,
  ParsedGenerativeWidget,
  TableWidget,
} from './generative-widget-registry.js';

export { McpServersPanel } from './mcp-servers-panel.js';
export type {
  McpServer,
  McpServerInput,
  McpServerScope,
  McpServerUpdate,
  McpServersApi,
  McpServersPanelProps,
  McpTestedTool,
  McpTestResult,
} from './mcp-servers-panel.js';

export { SplitWorkspace } from './split-workspace.js';
export type { SplitWorkspaceProps } from './split-workspace.js';

export { ModelRolesPanel } from './model-roles-panel.js';
export type {
  ModelRoleDefinition,
  ModelRoleSlotState,
  ModelRoleTestResult,
  ModelRolesApi,
  ModelRolesLoadResult,
  ModelRolesPanelProps,
} from './model-roles-panel.js';

export { ApiKeysApiError, ApiKeysPanel, apiKeysApi } from './api-keys-panel.js';
export type {
  ApiKeyCreateField,
  ApiKeyItem,
  ApiKeyListPage,
  ApiKeyListQuery,
  ApiKeyScopeOption,
  ApiKeysApi,
  ApiKeysHttpApi,
  ApiKeysMcpConfig,
  ApiKeysPanelProps,
  CreateApiKeyInput,
  CreateApiKeyResult,
} from './api-keys-panel.js';

export { AuditPanel, auditApi } from './audit-panel.js';
export type {
  AuditApi,
  AuditListItem,
  AuditListQuery,
  AuditListResult,
  AuditPanelProps,
} from './audit-panel.js';

export { ActivityList } from './activity-list.js';
export type {
  ActivityAction,
  ActivityEntry,
  ActivityLink,
  ActivityListProps,
  ActivityPage,
} from './activity-list.js';

export {
  DEFAULT_GLYPH,
  SERVICE_GLYPHS,
  SUITE_SERVICES,
  createIconSvg,
  createManifest,
} from '../icons/icons.js';
export type { FaviconOptions, SuiteService } from '../icons/icons.js';
