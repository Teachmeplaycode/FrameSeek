import { createContext } from 'react'

// Saved reports are always readable. Their actions need both the optional client and the service.
export const RECIPE_ON = import.meta.env.VITE_RECIPE === '1'
export const RecipeServiceContext = createContext(false)
