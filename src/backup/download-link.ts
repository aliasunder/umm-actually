import { timingSafeEqual } from "node:crypto"

/** Whether the signature in a download link is the one this server made. */
export const isValidSignature = ({
  expectedSignature,
  receivedSignature,
}: {
  expectedSignature: string
  receivedSignature: string
}): boolean => {
  return timingSafeEqual(
    Buffer.from(expectedSignature, "hex"),
    Buffer.from(receivedSignature, "hex"),
  )
}

export const ensureArchiveName = (snapshotId: string): string => `${snapshotId}.tar.gz`
