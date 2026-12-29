/**
 * Browsers share cookies between all ports of a host, so on an address like localhost:3000 any
 * other app built on better-auth would overwrite the login cookie under its default name.
 */
export function cookiePrefixFor(baseURL: string): string | undefined {
	const { port } = new URL(baseURL);
	return port ? `elmo-${port}` : undefined;
}
