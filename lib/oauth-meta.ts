import { origin, mcpResource, OAUTH_SCOPES } from './oauth'

const headers = { 'content-type': 'application/json', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' }

// RFC 9728 protected resource metadata for the MCP endpoint.
export const protectedResource = () => new Response(JSON.stringify({
  resource: mcpResource(),
  authorization_servers: [origin()],
  scopes_supported: [...OAUTH_SCOPES],
  bearer_methods_supported: ['header'],
  resource_name: 'Zaim mail',
  resource_documentation: `${origin()}/`,
}), { headers })

// RFC 8414 authorization server metadata.
export const authorizationServer = () => new Response(JSON.stringify({
  issuer: origin(),
  authorization_endpoint: `${origin()}/oauth/authorize`,
  token_endpoint: `${origin()}/api/oauth/token`,
  registration_endpoint: `${origin()}/api/oauth/register`,
  revocation_endpoint: `${origin()}/api/oauth/revoke`,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  revocation_endpoint_auth_methods_supported: ['none'],
  scopes_supported: [...OAUTH_SCOPES],
}), { headers })
