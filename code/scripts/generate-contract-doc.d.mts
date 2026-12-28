export function generateContractDoc(contract: {
  coreEnv: Record<string, any>;
  httpContract: Record<string, any>;
  errorCodes: Record<string, any>;
  mcpContract: any;
  catalogue: readonly any[];
  listContract?: any;
  rightsContract?: any;
  auditContract?: any;
}): string;
