/**
 * The limbs the 3D viewer highlights (there is no Rig tab, D-062 and D-103). `joints` are the viewport joint ids
 * (features/viewer/motion.ts maps the file's joints onto them), so clicking a joint selects its limb.
 * How accurately each limb was captured is not measured per limb yet, so a limb carries no score.
 */
export interface Limb {
  id: string
  name: string
  joints: string[]
}

export const LIMBS: Limb[] = [
  { id: 'head', name: 'Head and neck', joints: ['head', 'neck'] },
  { id: 'spine', name: 'Spine and hips', joints: ['chest', 'pelvis', 'l-shoulder', 'r-shoulder'] },
  { id: 'left-forearm', name: 'Left forearm', joints: ['l-elbow', 'l-wrist'] },
  { id: 'right-forearm', name: 'Right forearm', joints: ['r-elbow', 'r-wrist'] },
  { id: 'left-leg', name: 'Left leg', joints: ['l-knee'] },
  { id: 'right-leg', name: 'Right leg', joints: ['r-knee'] },
  { id: 'left-foot', name: 'Left foot', joints: ['l-foot'] },
  { id: 'right-foot', name: 'Right foot', joints: ['r-foot'] },
]
