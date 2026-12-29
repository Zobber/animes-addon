//Added by this fork: the shape of a Stremio stream as far as the ordering code needs it (the sources add more fields)
export interface Stream { url?: string, externalUrl?: string, infoHash?: string, name?: string, description?: string, [field: string]: unknown }
