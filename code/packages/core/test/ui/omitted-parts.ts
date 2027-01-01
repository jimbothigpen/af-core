const exception = { exception: { reason: 'Not under test.', approvedBy: 'test' } };

/** Every standard part but authentication, left out. */
export const omittedParts = {
  general: exception,
  preferences: exception,
  apiKeys: exception,
  providers: exception,
  modelRoles: exception,
  agents: exception,
  mcpServers: exception,
  infrastructure: exception,
  audit: exception,
};
