import { createSkillRepository } from '../../src/skills/repository.js';
import { listCharacterExportSkills } from '../../public/scripts/skills/embed-export-hook.js';
import { currentScopeForResources } from '../harness/storage-scope.js';

test('an empty real character repository returns no skills for export', async () => {
    const root = (await currentScopeForResources().directory('character-export-empty')).path;
    const skills = createSkillRepository(root);
    expect(await listCharacterExportSkills({ context: { skills }, characterFile: 'card.png' })).toEqual([]);
    expect(await listCharacterExportSkills({ context: { skills }, characterFile: '' })).toEqual([]);
});
