import { withApiscope } from '@apiscope/next'

const apiscope = withApiscope({ appName: 'next-fixture' })

export const register = apiscope.register
export const onRequestError = apiscope.onRequestError
