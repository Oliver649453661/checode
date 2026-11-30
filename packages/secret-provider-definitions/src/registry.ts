import { makeSecretProviderDefinitionRegistry } from "@cheche/secret-provider-core/shared/definition";
import * as OnePassword from "@cheche/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);
