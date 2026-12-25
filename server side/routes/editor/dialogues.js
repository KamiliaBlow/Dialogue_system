// Диалоги: сами диалоги, их персонажи, реплики, ветки, выборы, экспорт.
const express = require('express');
const Logger = require('../../utils/logger');
const { sanitizeAssetPath } = require('./shared');
const { portraitForClient } = require('../../utils/portrait');
const { normalizeAudiences, audiencesForClient, expandContinuations, expandJumps, jumpsFromBranches } = require('../../utils/dialogueFlow');

module.exports = (db, upload) => {
    const router = express.Router();

    // ==================== ДИАЛОГИ ====================
    
    // Получить все диалоги
    router.get('/dialogues', (req, res) => {
        db.all(`SELECT * FROM dialogues ORDER BY created_at DESC`, (err, dialogues) => {
            if (err) return res.status(500).json({ message: 'Ошибка получения диалогов' });
            res.json({ dialogues });
        });
    });

    // Получить диалог по ID или frequency
    router.get('/dialogues/:id', (req, res) => {
        const { id } = req.params;
        const isNumeric = !isNaN(id);
        
        const query = isNumeric 
            ? 'SELECT * FROM dialogues WHERE id = ?'
            : 'SELECT * FROM dialogues WHERE frequency = ?';
        
        db.get(query, [id], (err, dialogue) => {
            if (err) return res.status(500).json({ message: 'Ошибка получения диалога' });
            if (!dialogue) return res.status(404).json({ message: 'Диалог не найден' });
            
            // Получаем персонажей
            db.all(`SELECT c.*, gc.name as gc_name, gc.image as gc_image, gc.portrait_scale as gc_portrait_scale, gc.portrait_x as gc_portrait_x, gc.portrait_y as gc_portrait_y, gc.portrait_mirror as gc_portrait_mirror, gc.portrait_x_rel as gc_portrait_x_rel, gc.portrait_y_rel as gc_portrait_y_rel, gc.default_relation FROM characters c LEFT JOIN global_characters gc ON c.global_character_id = gc.id WHERE c.dialogue_id = ? ORDER BY c.sort_order`, [dialogue.id], (err, characters) => {
                if (err) return res.status(500).json({ message: 'Ошибка получения персонажей' });
                
                // Получаем ветки
                db.all('SELECT * FROM conversation_branches WHERE dialogue_id = ?', [dialogue.id], (err, branches) => {
                    if (err) return res.status(500).json({ message: 'Ошибка получения веток' });
                    
                    // Получаем все реплики для всех веток
                    const branchIds = branches.map(b => b.branch_id);
                    const placeholders = branchIds.map(() => '?').join(',');
                    
                    db.all(`SELECT c.*, ch.name as character_name 
                            FROM conversations c 
                            LEFT JOIN characters ch ON c.character_id = ch.id
                            WHERE c.dialogue_id = ? 
                            ORDER BY c.branch_id, c.sort_order`, 
                        [dialogue.id], (err, conversations) => {
                        if (err) return res.status(500).json({ message: 'Ошибка получения реплик' });
                        
                        // Получаем выборы для реплик
                        const convIds = conversations.map(c => c.id);
                        if (convIds.length === 0) {
                            res.json({ dialogue, characters, branches, conversations, choices: [], variants: [] });
                            return;
                        }

                        db.all(`SELECT * FROM choice_options WHERE conversation_id IN (${convIds.map(() => '?').join(',')}) ORDER BY sort_order`,
                            convIds, (err, choices) => {
                            if (err) return res.status(500).json({ message: 'Ошибка получения выборов' });
                            db.all(`SELECT * FROM conversation_variants WHERE conversation_id IN (${convIds.map(() => '?').join(',')})`,
                                convIds, (err, variants) => {
                                if (err) return res.status(500).json({ message: 'Ошибка получения вариантов реплик' });
                                db.all('SELECT edge_key, points FROM dialogue_edge_points WHERE dialogue_id = ?', [dialogue.id], (err, rows) => {
                                    if (err) return res.status(500).json({ message: 'Ошибка получения перемычек' });
                                    const edgePoints = {};
                                    (rows || []).forEach(r => { try { edgePoints[r.edge_key] = JSON.parse(r.points); } catch { /* битая запись */ } });
                                    res.json({ dialogue, characters, branches, conversations, choices, variants, edgePoints });
                                });
                            });
                        });
                    });
                });
            });
        });
    });

    // Создать диалог
    router.post('/dialogues', (req, res) => {
        const { frequency, title, allowedUsers, isActive, maxRepeats } = req.body;
        
        if (!frequency) {
            return res.status(400).json({ message: 'Frequency обязательна' });
        }
        
        db.run(`INSERT INTO dialogues (frequency, title, allowed_users, is_active, max_repeats) VALUES (?, ?, ?, ?, ?)`,
            [frequency, title || frequency, JSON.stringify(allowedUsers || [-1]), isActive !== undefined ? (isActive ? 1 : 0) : 1, maxRepeats !== undefined ? maxRepeats : 1],
            function(err) {
                if (err) {
                    if (err.message.includes('UNIQUE')) {
                        return res.status(400).json({ message: 'Диалог с такой частотой уже существует' });
                    }
                    return res.status(500).json({ message: 'Ошибка создания диалога' });
                }
                
                // Создаем главную ветку
                db.run(`INSERT INTO conversation_branches (dialogue_id, branch_id) VALUES (?, 'main')`,
                    [this.lastID], (err) => {
                        if (err) Logger.error('Error creating main branch:', err);
                    });
                
                res.status(201).json({ 
                    message: 'Диалог создан', 
                    dialogueId: this.lastID 
                });
            });
    });

    // Обновить диалог
    router.put('/dialogues/:id', (req, res) => {
        const { id } = req.params;
        const { frequency, title, allowedUsers, isActive, maxRepeats } = req.body;
        
        db.run(`UPDATE dialogues SET frequency = ?, title = ?, allowed_users = ?, is_active = ?, max_repeats = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [frequency, title, JSON.stringify(allowedUsers || [-1]), isActive !== undefined ? (isActive ? 1 : 0) : 1, maxRepeats !== undefined ? maxRepeats : 1, id],
            function(err) {
                if (err) return res.status(500).json({ message: 'Ошибка обновления диалога' });
                if (this.changes === 0) return res.status(404).json({ message: 'Диалог не найден' });
                res.json({ message: 'Диалог обновлен' });
            });
    });

    // Удалить диалог
    router.delete('/dialogues/:id', (req, res) => {
        const { id } = req.params;
        
        db.get('SELECT frequency FROM dialogues WHERE id = ?', [id], (err, dialogue) => {
            if (err) return res.status(500).json({ message: 'Ошибка получения диалога' });
            if (!dialogue) return res.status(404).json({ message: 'Диалог не найден' });
            
            const frequency = dialogue.frequency;
            
            db.serialize(() => {
                db.run('BEGIN TRANSACTION');
                
                db.run('DELETE FROM dialogue_access WHERE frequency = ?', [frequency], (err) => {
                    if (err) Logger.error('Error deleting dialogue_access:', err);
                });
                
                db.run('DELETE FROM dialogue_progress WHERE frequency = ?', [frequency], (err) => {
                    if (err) Logger.error('Error deleting dialogue_progress:', err);
                });
                
                db.run('DELETE FROM user_choices WHERE frequency = ?', [frequency], (err) => {
                    if (err) Logger.error('Error deleting user_choices:', err);
                });
                
                db.run('DELETE FROM dialogue_repeats WHERE frequency = ?', [frequency], (err) => {
                    if (err) Logger.error('Error deleting dialogue_repeats:', err);
                });
                
                db.all('SELECT id FROM conversations WHERE dialogue_id = ?', [id], (err, conversations) => {
                    if (err) {
                        db.run('ROLLBACK');
                        return res.status(500).json({ message: 'Ошибка получения реплик' });
                    }
                    
                    const convIds = conversations.map(c => c.id);
                    let deleteChoices = Promise.resolve();
                    
                    if (convIds.length > 0) {
                        const placeholders = convIds.map(() => '?').join(',');
                        deleteChoices = new Promise((resolve, reject) => {
                            db.run(`DELETE FROM choice_options WHERE conversation_id IN (${placeholders})`, convIds, (err) => {
                                if (err) reject(err);
                                else resolve();
                            });
                        });
                    }
                    
                    deleteChoices.then(() => {
                        db.run('DELETE FROM conversations WHERE dialogue_id = ?', [id], (err) => {
                            if (err) {
                                db.run('ROLLBACK');
                                return res.status(500).json({ message: 'Ошибка удаления реплик' });
                            }
                            
                            db.run('DELETE FROM conversation_branches WHERE dialogue_id = ?', [id], (err) => {
                                if (err) {
                                    db.run('ROLLBACK');
                                    return res.status(500).json({ message: 'Ошибка удаления веток' });
                                }
                                
                                db.run('DELETE FROM characters WHERE dialogue_id = ?', [id], (err) => {
                                    if (err) {
                                        db.run('ROLLBACK');
                                        return res.status(500).json({ message: 'Ошибка удаления персонажей' });
                                    }
                                    
                                    db.run('DELETE FROM dialogues WHERE id = ?', [id], function(err) {
                                        if (err) {
                                            db.run('ROLLBACK');
                                            return res.status(500).json({ message: 'Ошибка удаления диалога' });
                                        }
                                        
                                        db.run('COMMIT');
                                        res.json({ message: 'Диалог и все связанные данные удалены' });
                                    });
                                });
                            });
                        });
                    }).catch(err => {
                        db.run('ROLLBACK');
                        res.status(500).json({ message: 'Ошибка удаления выборов' });
                    });
                });
            });
        });
    });

    // ==================== ПЕРСОНАЖИ ====================
    
    router.post('/characters', (req, res) => {
        const { dialogueId, globalCharacterId, voice, voiceMode, voiceDuration, window } = req.body;
        
        if (!dialogueId || !globalCharacterId) {
            return res.status(400).json({ message: 'dialogueId и globalCharacterId обязательны' });
        }
        
        db.get('SELECT name FROM global_characters WHERE id = ?', [globalCharacterId], (err, gc) => {
            if (err || !gc) return res.status(400).json({ message: 'Глобальный персонаж не найден' });
            
            db.run(`INSERT INTO characters (dialogue_id, name, image, global_character_id, voice, voice_mode, voice_duration, window) VALUES (?, ?, '', ?, ?, ?, ?, ?)`,
                [dialogueId, gc.name, globalCharacterId, voice || '', voiceMode || 'none', voiceDuration || 0, window || 1],
                function(err) {
                    if (err) return res.status(500).json({ message: 'Ошибка создания персонажа' });
                    res.status(201).json({ message: 'Персонаж создан', characterId: this.lastID });
                });
        });
    });

    router.put('/characters/:id', (req, res) => {
        const { id } = req.params;
        const { voice, voiceMode, voiceDuration, window } = req.body;
        
        db.run(`UPDATE characters SET voice = ?, voice_mode = ?, voice_duration = ?, window = ? WHERE id = ?`,
            [voice || '', voiceMode || 'none', voiceDuration || 0, window || 1, id],
            function(err) {
                if (err) return res.status(500).json({ message: 'Ошибка обновления персонажа' });
                if (this.changes === 0) return res.status(404).json({ message: 'Персонаж не найден' });
                res.json({ message: 'Персонаж обновлен' });
            });
    });

    // Удалить персонажа
    router.delete('/characters/:id', (req, res) => {
        db.run('DELETE FROM characters WHERE id = ?', [req.params.id], function(err) {
            if (err) return res.status(500).json({ message: 'Ошибка удаления персонажа' });
            if (this.changes === 0) return res.status(404).json({ message: 'Персонаж не найден' });
            res.json({ message: 'Персонаж удален' });
        });
    });

    // ==================== РЕПЛИКИ ====================
    
    // Тишина в начале озвучки, мс (0–10 с): терминал начинает печать вместе с голосом.
    const voiceOffsetOf = value => Math.max(0, Math.min(10000, Math.round(parseFloat(value) || 0)));

    // Скорость по фразам (ROADMAP, задача 9, шаг C): на каждую фразу текста [мс/символ внутри, мс/символ после]
    // (client side/scripts/typing-text.js, expandProfile). Хранится JSON-строкой; что угодно другое — пусто
    // (терминал возьмёт одну скорость).
    const typingProfileOf = value => {
        let list = value;
        if (typeof list === 'string') {
            try { list = JSON.parse(list); } catch { return ''; }
        }
        if (!Array.isArray(list) || !list.length || list.length > 500) return '';
        const clean = [];
        for (const entry of list) {
            if (!Array.isArray(entry) || entry.length !== 2) return '';
            const speeds = entry.map(Number);
            if (!speeds.every(s => Number.isFinite(s) && s >= 1 && s <= 500)) return '';
            clean.push(speeds.map(Math.round));
        }
        return JSON.stringify(clean);
    };
    const parseProfile = raw => {
        if (!raw) return null;
        try { const list = JSON.parse(raw); return Array.isArray(list) && list.length ? list : null; } catch { return null; }
    };

    // Создать реплику
router.post('/conversations', (req, res) => {
        const { dialogueId, branchId, characterId, text, customImage, fakeName, voiceline, typingSpeed, sortOrder } = req.body;
        
        if (!dialogueId || !characterId || !text) {
            return res.status(400).json({ message: 'dialogueId, characterId и text обязательны' });
        }
        
        db.run(`INSERT INTO conversations (dialogue_id, branch_id, character_id, text, custom_image, fake_name, voiceline, typing_speed, voice_offset, typing_profile, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [dialogueId, branchId || 'main', characterId, text, customImage, fakeName, voiceline, typingSpeed || 0, voiceOffsetOf(req.body.voiceOffset), typingProfileOf(req.body.typingProfile), sortOrder || 0],
            function(err) {
                if (err) return res.status(500).json({ message: 'Ошибка создания реплики' });
                res.status(201).json({ message: 'Реплика создана', conversationId: this.lastID });
            });
    });

    // ==================== ВАРИАНТЫ РЕПЛИК ДЛЯ СОСЛОВИЙ ====================
    // Основная реплика — для Лансера. Вариант заменяет её для аудитории: cavalier (Кавалер в Доме)
    // или exile (Кавалер-изгнанник). Своя озвучка обязательна к своему тексту.
    const AUDIENCES = ['cavalier', 'exile'];
    const assetOrEmpty = value => {
        if (value === undefined || value === null || value === '') return '';
        const safe = typeof value === 'string' ? sanitizeAssetPath(value) : null;
        return safe;   // null — недопустимый путь
    };

    router.put('/conversations/:id/variants/:audience', (req, res) => {
        const { id, audience } = req.params;
        if (!AUDIENCES.includes(audience)) return res.status(400).json({ message: 'Неизвестная аудитория варианта' });

        const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
        if (!text) return res.status(400).json({ message: 'Текст варианта обязателен' });
        if (text.length > 5000) return res.status(400).json({ message: 'Текст варианта слишком длинный' });

        const voiceline = assetOrEmpty(req.body.voiceline);
        const customImage = assetOrEmpty(req.body.customImage);
        if (voiceline === null || customImage === null) return res.status(400).json({ message: 'Недопустимый путь файла' });
        const fakeName = typeof req.body.fakeName === 'string' ? req.body.fakeName.trim().slice(0, 100) : '';
        const typingSpeed = Math.max(0, Math.min(500, parseFloat(req.body.typingSpeed) || 0));
        const voiceOffset = voiceOffsetOf(req.body.voiceOffset);
        const typingProfile = typingProfileOf(req.body.typingProfile);

        db.get('SELECT id FROM conversations WHERE id = ?', [id], (err, conversation) => {
            if (err) return res.status(500).json({ message: 'Ошибка' });
            if (!conversation) return res.status(404).json({ message: 'Реплика не найдена' });
            db.run(`INSERT INTO conversation_variants (conversation_id, audience, text, voiceline, fake_name, custom_image, typing_speed, voice_offset, typing_profile, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                    ON CONFLICT(conversation_id, audience) DO UPDATE SET
                        text = excluded.text,
                        voiceline = excluded.voiceline,
                        fake_name = excluded.fake_name,
                        custom_image = excluded.custom_image,
                        typing_speed = excluded.typing_speed,
                        voice_offset = excluded.voice_offset,
                        typing_profile = excluded.typing_profile,
                        updated_at = CURRENT_TIMESTAMP`,
                [id, audience, text, voiceline, fakeName, customImage, typingSpeed, voiceOffset, typingProfile],
                function(err) {
                    if (err) return res.status(500).json({ message: 'Ошибка сохранения варианта' });
                    res.json({ message: 'Вариант сохранён' });
                });
        });
    });

    router.delete('/conversations/:id/variants/:audience', (req, res) => {
        const { id, audience } = req.params;
        if (!AUDIENCES.includes(audience)) return res.status(400).json({ message: 'Неизвестная аудитория варианта' });
        db.run('DELETE FROM conversation_variants WHERE conversation_id = ? AND audience = ?', [id, audience], function(err) {
            if (err) return res.status(500).json({ message: 'Ошибка удаления варианта' });
            res.json({ message: this.changes ? 'Вариант удалён' : 'Варианта не было' });
        });
    });

    router.put('/conversations/:id', (req, res) => {
        const { id } = req.params;
        const { branchId, characterId, text, customImage, fakeName, voiceline, typingSpeed, sortOrder } = req.body;
        
        db.run(`UPDATE conversations SET branch_id = ?, character_id = ?, text = ?, custom_image = ?, fake_name = ?, voiceline = ?, typing_speed = ?, voice_offset = ?, typing_profile = ?, sort_order = ? WHERE id = ?`,
            [branchId, characterId, text, customImage, fakeName, voiceline, typingSpeed || 0, voiceOffsetOf(req.body.voiceOffset), typingProfileOf(req.body.typingProfile), sortOrder, id],
            function(err) {
                if (err) return res.status(500).json({ message: 'Ошибка обновления реплики' });
                if (this.changes === 0) return res.status(404).json({ message: 'Реплика не найдена' });
                res.json({ message: 'Реплика обновлена' });
            });
    });

    // Единое продолжение выбора: ветка, в которую сходятся ответы после своих реплик (null — снять).
    router.put('/conversations/:id/continue', (req, res) => {
        const { id } = req.params;
        const raw = req.body.continueBranch;
        const continueBranch = typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 200) : null;
        db.get('SELECT * FROM conversations WHERE id = ?', [id], (err, conv) => {
            if (err) return res.status(500).json({ message: 'Ошибка получения реплики' });
            if (!conv) return res.status(404).json({ message: 'Реплика не найдена' });
            const save = () => db.run('UPDATE conversations SET continue_branch = ? WHERE id = ?', [continueBranch, id], (err) => {
                if (err) return res.status(500).json({ message: 'Ошибка сохранения продолжения' });
                res.json({ message: continueBranch ? 'Единое продолжение сохранено' : 'Единое продолжение снято' });
            });
            if (!continueBranch) return save();
            if (continueBranch === 'main' || continueBranch === conv.branch_id) {
                return res.status(400).json({ message: 'Продолжением не может быть ветка, где стоит сам выбор' });
            }
            db.get('SELECT id FROM conversations WHERE dialogue_id = ? AND branch_id = ? LIMIT 1',
                [conv.dialogue_id, continueBranch], (err, first) => {
                if (err) return res.status(500).json({ message: 'Ошибка проверки ветки' });
                if (!first) return res.status(400).json({ message: 'В ветке продолжения нет реплик' });
                save();
            });
        });
    });

    // Удалить реплику
    router.delete('/conversations/:id', (req, res) => {
        const conversationId = req.params.id;
        
        db.get('SELECT * FROM conversations WHERE id = ?', [conversationId], (err, conv) => {
            if (err) return res.status(500).json({ message: 'Ошибка получения реплики' });
            if (!conv) return res.status(404).json({ message: 'Реплика не найдена' });
            
            db.all('SELECT * FROM choice_options WHERE conversation_id = ?', [conversationId], (err, choices) => {
                if (err) return res.status(500).json({ message: 'Ошибка получения выборов' });
                
                if (choices.length > 0) {
                    // Ветки, куда вели ответы этого выбора (повторы не повторяем)
                    const targetBranches = [...new Set(choices
                        .filter(ch => ch.target_branch)
                        .map(ch => ch.target_branch))];
                    
                    const deleteBranches = () => {
                        let completed = 0;
                        const total = targetBranches.length;
                        
                        if (total === 0) {
                            deleteChoicesAndConversation();
                            return;
                        }
                        
                        targetBranches.forEach(branchId => {
                            const branchDone = () => {
                                completed++;
                                if (completed === total) {
                                    deleteChoicesAndConversation();
                                }
                            };
                            
                            // «main» — основная ветка диалога, её не трогаем
                            if (branchId === 'main') return branchDone();
                            
                            // Ветка уходит только если её больше никто не использует: чужие ответы с тем же переходом,
                            // единые продолжения и переходы других веток. Иначе вместе с репликой стирались чужие реплики.
                            db.get(`SELECT (SELECT COUNT(*) FROM choice_options co JOIN conversations c ON c.id = co.conversation_id
                                          WHERE c.dialogue_id = ? AND co.target_branch = ? AND co.conversation_id != ?)
                                     + (SELECT COUNT(*) FROM conversations
                                          WHERE dialogue_id = ? AND continue_branch = ? AND id != ?)
                                     + (SELECT COUNT(*) FROM conversation_branches
                                          WHERE dialogue_id = ? AND next_branch = ?) AS refs`,
                                [conv.dialogue_id, branchId, conversationId,
                                 conv.dialogue_id, branchId, conversationId,
                                 conv.dialogue_id, branchId],
                                (err, row) => {
                                    if (err || !row || row.refs > 0) return branchDone();
                                    deleteBranch(branchId, branchDone);
                                });
                        });
                    };
                    
                    // Ветка целиком: ответы её реплик, сами реплики (варианты реплик — триггером), запись ветки.
                    // Каскады внешних ключей в базе не включены, поэтому ответы удаляются явно.
                    const deleteBranch = (branchId, done) => {
                        db.run(`DELETE FROM choice_options WHERE conversation_id IN
                                   (SELECT id FROM conversations WHERE dialogue_id = ? AND branch_id = ?)`,
                            [conv.dialogue_id, branchId], (err) => {
                                if (err) Logger.error('Error deleting choices in branch:', err);
                                
                                db.run('DELETE FROM conversations WHERE dialogue_id = ? AND branch_id = ?', 
                                    [conv.dialogue_id, branchId], (err) => {
                                        if (err) Logger.error('Error deleting conversations in branch:', err);
                                        
                                        db.run('DELETE FROM conversation_branches WHERE dialogue_id = ? AND branch_id = ?', 
                                            [conv.dialogue_id, branchId], (err) => {
                                                if (err) Logger.error('Error deleting branch:', err);
                                                done();
                                            });
                                    });
                            });
                    };
                    
                    const deleteChoicesAndConversation = () => {
                        db.run('DELETE FROM choice_options WHERE conversation_id = ?', [conversationId], (err) => {
                            if (err) Logger.error('Error deleting choices:', err);
                            
                            db.run('DELETE FROM conversations WHERE id = ?', [conversationId], function(err) {
                                if (err) return res.status(500).json({ message: 'Ошибка удаления реплики' });
                                res.json({ message: 'Реплика и связанные данные удалены' });
                            });
                        });
                    };
                    
                    deleteBranches();
                } else {
                    db.run('DELETE FROM conversations WHERE id = ?', [conversationId], function(err) {
                        if (err) return res.status(500).json({ message: 'Ошибка удаления реплики' });
                        res.json({ message: 'Реплика удалена' });
                    });
                }
            });
        });
    });

    // ==================== ВЕТКИ ====================
    
    // Создать ветку с репликой и выбором (для новых веток из choices)
    router.post('/branches/with-conversation', (req, res) => {
        const { dialogueId, branchId, characterId, conversationId, choiceId, optionId, optionText, sortOrder } = req.body;
        const relation = relationFields(req.body);
        const estateTexts = optionEstateTexts(req.body);
        
        if (!dialogueId || !branchId || !characterId) {
            return res.status(400).json({ message: 'dialogueId, branchId и characterId обязательны' });
        }
        
        db.serialize(() => {
            db.run('BEGIN TRANSACTION');
            
            db.run(`INSERT INTO conversation_branches (dialogue_id, branch_id) VALUES (?, ?)`,
                [dialogueId, branchId], (err) => {
                    if (err) {
                        db.run('ROLLBACK');
                        if (err.message.includes('UNIQUE')) {
                            return res.status(400).json({ message: 'Ветка с таким ID уже существует' });
                        }
                        return res.status(500).json({ message: 'Ошибка создания ветки' });
                    }
                    
                    db.run(`INSERT INTO conversations (dialogue_id, branch_id, character_id, text, sort_order) VALUES (?, ?, ?, ?, ?)`,
                        [dialogueId, branchId, characterId, '[Новая реплика - отредактируйте]', 0], (err) => {
                            if (err) {
                                db.run('ROLLBACK');
                                return res.status(500).json({ message: 'Ошибка создания реплики' });
                            }
                            
                            db.run(`INSERT INTO choice_options (conversation_id, choice_id, option_id, option_text, target_branch, sort_order,
                                        relation_global_char_id, relation_require_min, relation_require_max, relation_effect,
                                        option_text_cavalier, option_text_exile, option_audiences) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                                [conversationId, choiceId, optionId, optionText, branchId, sortOrder || 0,
                                 relation.charId, relation.min, relation.max, relation.effect,
                                 estateTexts.cavalier, estateTexts.exile, normalizeAudiences(req.body.optionAudiences)], function(err) {
                                    if (err) {
                                        db.run('ROLLBACK');
                                        return res.status(500).json({ message: 'Ошибка создания выбора' });
                                    }
                                    
                                    db.run('COMMIT');
                                    res.status(201).json({ 
                                        message: 'Ветка, реплика и выбор созданы', 
                                        branchId,
                                        choiceOptionId: this.lastID 
                                    });
                                });
                        });
                });
        });
    });
    
    // Создать ветку
    router.post('/branches', (req, res) => {
        const { dialogueId, branchId, parentChoiceId } = req.body;
        
        if (!dialogueId || !branchId) {
            return res.status(400).json({ message: 'dialogueId и branchId обязательны' });
        }
        
        db.run(`INSERT INTO conversation_branches (dialogue_id, branch_id, parent_choice_id) VALUES (?, ?, ?)`,
            [dialogueId, branchId, parentChoiceId],
            function(err) {
                if (err) {
                    if (err.message.includes('UNIQUE')) {
                        return res.status(400).json({ message: 'Ветка с таким ID уже существует' });
                    }
                    return res.status(500).json({ message: 'Ошибка создания ветки' });
                }
                res.status(201).json({ message: 'Ветка создана' });
            });
    });

    // Удалить ветку
    router.delete('/branches/:dialogueId/:branchId', (req, res) => {
        const { dialogueId, branchId } = req.params;
        
        if (branchId === 'main') {
            return res.status(400).json({ message: 'Нельзя удалить главную ветку' });
        }
        
        db.run('DELETE FROM conversation_branches WHERE dialogue_id = ? AND branch_id = ?', 
            [dialogueId, branchId], function(err) {
                if (err) return res.status(500).json({ message: 'Ошибка удаления ветки' });
                
                // Удаляем реплики ветки
                db.run('DELETE FROM conversations WHERE dialogue_id = ? AND branch_id = ?', 
                    [dialogueId, branchId]);
                
                res.json({ message: 'Ветка удалена' });
            });
    });

    // Создать связь A → B (протягивание связи в студии). A — последняя реплика своей ветки, без выбора
    // и без перехода дальше. Два режима:
    //  - B — начало отдельного дерева (к ней ничего не ведёт): B и всё после неё переезжают в конец
    //    ветки A — так отрезанное ножницами дерево пришивается обратно целиком (как раньше);
    //  - к B уже что-то ведёт (предыдущая реплика, ответ, продолжение, переход): ноды сводятся в одну.
    //    Ветка A получает переход к B (conversation_branches.next_branch). Если B стоит в середине ветки,
    //    B и всё после неё выносятся в свою ветку merge_*, а прежняя часть ветки переходит к ней.
    // Нельзя: связь к началу диалога и связь, которая замкнёт диалог в круг.
    const dbAll = (sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));
    const dbRun = (sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, function(err) { return err ? reject(err) : resolve(this); }));
    const setNextBranch = (dialogueId, branchId, nextBranch) => dbRun(
        `INSERT INTO conversation_branches (dialogue_id, branch_id, next_branch) VALUES (?, ?, ?)
         ON CONFLICT(dialogue_id, branch_id) DO UPDATE SET next_branch = excluded.next_branch`,
        [dialogueId, branchId, nextBranch]);

    class LinkError extends Error {}

    router.post('/conversations/link', async (req, res) => {
        const { fromConversationId, toConversationId } = req.body;
        if (!fromConversationId || !toConversationId) {
            return res.status(400).json({ message: 'fromConversationId и toConversationId обязательны' });
        }
        if (String(fromConversationId) === String(toConversationId)) {
            return res.status(400).json({ message: 'Нельзя связать реплику саму с собой' });
        }
        let inTransaction = false;
        try {
            const pair = await dbAll('SELECT * FROM conversations WHERE id IN (?, ?)', [fromConversationId, toConversationId]);
            const from = pair.find(r => String(r.id) === String(fromConversationId));
            const to = pair.find(r => String(r.id) === String(toConversationId));
            if (!from || !to) return res.status(404).json({ message: 'Реплика не найдена' });
            if (from.dialogue_id !== to.dialogue_id) throw new LinkError('Реплики из разных диалогов');
            const dialogueId = from.dialogue_id;

            const convs = await dbAll('SELECT id, branch_id, sort_order, continue_branch FROM conversations WHERE dialogue_id = ? ORDER BY sort_order, id', [dialogueId]);
            const convIds = convs.map(c => c.id);
            const choices = convIds.length
                ? await dbAll(`SELECT conversation_id, target_branch FROM choice_options WHERE conversation_id IN (${convIds.map(() => '?').join(',')})`, convIds)
                : [];
            const branchRows = await dbAll('SELECT branch_id, next_branch FROM conversation_branches WHERE dialogue_id = ?', [dialogueId]);
            const nextOf = new Map(branchRows.filter(b => b.next_branch).map(b => [b.branch_id, b.next_branch]));
            const inBranch = branchId => convs.filter(c => c.branch_id === branchId);

            if (choices.some(ch => ch.conversation_id === from.id)) throw new LinkError('У исходной реплики есть выбор: она ведёт в ветки ответов');
            if (inBranch(from.branch_id).some(c => c.sort_order > from.sort_order)) {
                throw new LinkError('У реплики уже есть следующая. Сначала обрежьте ту связь ножницами');
            }
            if (nextOf.has(from.branch_id)) throw new LinkError('Реплика уже ведёт дальше. Сначала обрежьте ту связь ножницами');

            const toBranch = inBranch(to.branch_id);
            const isBranchStart = !toBranch.some(c => c.sort_order < to.sort_order);
            if (isBranchStart && to.branch_id === 'main') throw new LinkError('Это начало диалога — к нему нельзя присоединить');

            // Замкнёт ли связь круг: можно ли из ветки B (дальше по диалогу) добраться до ветки A.
            const reachable = new Set();
            const queue = [to.branch_id];
            while (queue.length) {
                const b = queue.shift();
                if (!b || reachable.has(b)) continue;
                reachable.add(b);
                if (nextOf.has(b)) queue.push(nextOf.get(b));
                inBranch(b).forEach(c => {
                    if (c.continue_branch) queue.push(c.continue_branch);
                    choices.filter(ch => ch.conversation_id === c.id).forEach(ch => queue.push(ch.target_branch));
                });
            }
            if (reachable.has(from.branch_id)) throw new LinkError('Связь замкнёт диалог в круг');

            const hasIncoming = !isBranchStart
                || choices.some(ch => ch.target_branch === to.branch_id)
                || convs.some(c => c.continue_branch === to.branch_id)
                || [...nextOf.values()].includes(to.branch_id);
            const tail = toBranch.filter(c => c.sort_order >= to.sort_order);

            await dbRun('BEGIN TRANSACTION');
            inTransaction = true;
            let mode;
            if (!hasIncoming) {
                // Отдельное дерево пришивается в конец ветки A; его переход дальше (если был) — тоже.
                mode = 'move';
                for (const [i, t] of tail.entries()) {
                    await dbRun('UPDATE conversations SET branch_id = ?, sort_order = ? WHERE id = ?', [from.branch_id, from.sort_order + 1 + i, t.id]);
                }
                if (nextOf.has(to.branch_id)) {
                    await setNextBranch(dialogueId, from.branch_id, nextOf.get(to.branch_id));
                    await setNextBranch(dialogueId, to.branch_id, null);
                }
            } else {
                mode = 'merge';
                let target = to.branch_id;
                if (!isBranchStart) {
                    // B в середине ветки: выносим B и хвост в свою ветку, прежняя часть переходит к ней.
                    target = `merge_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
                    const prev = toBranch.filter(c => c.sort_order < to.sort_order).pop();
                    await dbRun('INSERT INTO conversation_branches (dialogue_id, branch_id, next_branch) VALUES (?, ?, ?)',
                        [dialogueId, target, nextOf.get(to.branch_id) || null]);
                    for (const [i, t] of tail.entries()) {
                        await dbRun('UPDATE conversations SET branch_id = ?, sort_order = ? WHERE id = ?', [target, i, t.id]);
                    }
                    await setNextBranch(dialogueId, to.branch_id, target);
                    // Перемычки бывшей связи prev → B переносятся на связь-переход.
                    if (prev) {
                        await dbRun('UPDATE dialogue_edge_points SET edge_key = ? WHERE dialogue_id = ? AND edge_key = ?',
                            [`jump:${prev.id}:${to.id}`, dialogueId, `seq:${prev.id}:${to.id}`]);
                    }
                }
                await setNextBranch(dialogueId, from.branch_id, target);
            }
            await dbRun('COMMIT');
            inTransaction = false;
            res.json({ message: mode === 'merge' ? 'Ноды сведены в одну' : 'Связь создана', mode, moved: mode === 'move' ? tail.length : 0 });
        } catch (error) {
            if (inTransaction) db.run('ROLLBACK');
            if (error instanceof LinkError) return res.status(400).json({ message: error.message });
            Logger.error('Link error:', error.message);
            res.status(500).json({ message: 'Ошибка создания связи' });
        }
    });

    // Сдвинуть sort_order реплик в ветке (для вставки перед)
    router.post('/conversations/shift', (req, res) => {
        const { dialogueId, branchId, fromSortOrder } = req.body;
        
        if (!dialogueId || !branchId || fromSortOrder === undefined) {
            return res.status(400).json({ message: 'dialogueId, branchId и fromSortOrder обязательны' });
        }
        
        db.all(
            'SELECT id, sort_order FROM conversations WHERE dialogue_id = ? AND branch_id = ? AND sort_order >= ? ORDER BY sort_order DESC',
            [dialogueId, branchId, fromSortOrder],
            (err, convs) => {
                if (err) return res.status(500).json({ message: 'Ошибка получения реплик' });
                
                let done = 0;
                if (convs.length === 0) return res.json({ message: 'ОК' });
                
                convs.forEach(conv => {
                    db.run('UPDATE conversations SET sort_order = ? WHERE id = ?',
                        [conv.sort_order + 1, conv.id],
                        (err) => {
                            if (err) Logger.error('Error shifting conversation:', err);
                            done++;
                            if (done === convs.length) res.json({ message: 'ОК' });
                        }
                    );
                });
            }
        );
    });

    // Перемычки линии связи (студия): пустой список — линия снова идёт напрямую.
    router.put('/dialogues/:id/edge-points', (req, res) => {
        const { edgeKey, points } = req.body;
        if (typeof edgeKey !== 'string' || !/^(seq:\d+:\d+|choice:\d+|cont:\d+:\d+|jump:\d+:\d+)$/.test(edgeKey)) {
            return res.status(400).json({ message: 'Неизвестная связь' });
        }
        if (!Array.isArray(points) || points.length > 30) return res.status(400).json({ message: 'Некорректные точки' });
        const clean = points.map(p => ({
            dx: Math.round(Math.max(-20000, Math.min(20000, Number(p?.dx) || 0)) * 10) / 10,
            dy: Math.round(Math.max(-20000, Math.min(20000, Number(p?.dy) || 0)) * 10) / 10
        }));
        const done = err => err ? res.status(500).json({ message: 'Ошибка сохранения перемычек' }) : res.json({ message: 'Сохранено' });
        if (!clean.length) {
            return db.run('DELETE FROM dialogue_edge_points WHERE dialogue_id = ? AND edge_key = ?', [req.params.id, edgeKey], done);
        }
        db.run(`INSERT INTO dialogue_edge_points (dialogue_id, edge_key, points, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(dialogue_id, edge_key) DO UPDATE SET points = excluded.points, updated_at = CURRENT_TIMESTAMP`,
            [req.params.id, edgeKey, JSON.stringify(clean)], done);
    });

    // Обрезать связь в дереве (ножницы в студии).
    //  - sequential: A → B внутри ветки. B и всё после неё уходят в новую ветку detached_*,
    //    порядок сохраняется; ветка до A остаётся на месте.
    //  - choice: ответ → ветка. Ответ остаётся, но больше никуда не ведёт (диалог на нём завершается).
    router.post('/conversations/cut', (req, res) => {
        const { type, fromConversationId, toConversationId, choiceOptionId } = req.body;

        if (type === 'choice') {
            if (!choiceOptionId) return res.status(400).json({ message: 'choiceOptionId обязателен' });
            return db.run('UPDATE choice_options SET target_branch = NULL WHERE id = ?', [choiceOptionId], function(err) {
                if (err) return res.status(500).json({ message: 'Ошибка обрезки связи' });
                if (this.changes === 0) return res.status(404).json({ message: 'Ответ не найден' });
                db.run('DELETE FROM dialogue_edge_points WHERE edge_key = ?', [`choice:${choiceOptionId}`]);
                res.json({ message: 'Связь ответа обрезана' });
            });
        }

        // Связь «единого продолжения»: снимается у выбора целиком, ветка продолжения остаётся.
        if (type === 'continue') {
            const { choiceConversationId } = req.body;
            if (!choiceConversationId) return res.status(400).json({ message: 'choiceConversationId обязателен' });
            return db.run('UPDATE conversations SET continue_branch = NULL WHERE id = ?', [choiceConversationId], function(err) {
                if (err) return res.status(500).json({ message: 'Ошибка обрезки связи' });
                if (this.changes === 0) return res.status(404).json({ message: 'Реплика не найдена' });
                db.run("DELETE FROM dialogue_edge_points WHERE edge_key LIKE ?", [`cont:${choiceConversationId}:%`]);
                res.json({ message: 'Единое продолжение снято' });
            });
        }

        // Переход ветки (сведённые ноды): ветка A больше никуда не ведёт, ветка B остаётся как есть.
        if (type === 'jump') {
            if (!fromConversationId) return res.status(400).json({ message: 'fromConversationId обязателен' });
            return db.get('SELECT dialogue_id, branch_id FROM conversations WHERE id = ?', [fromConversationId], (err, from) => {
                if (err) return res.status(500).json({ message: 'Ошибка получения реплики' });
                if (!from) return res.status(404).json({ message: 'Реплика не найдена' });
                db.run('UPDATE conversation_branches SET next_branch = NULL WHERE dialogue_id = ? AND branch_id = ?', [from.dialogue_id, from.branch_id], (err) => {
                    if (err) return res.status(500).json({ message: 'Ошибка обрезки связи' });
                    if (toConversationId) {
                        db.run('DELETE FROM dialogue_edge_points WHERE dialogue_id = ? AND edge_key = ?',
                            [from.dialogue_id, `jump:${fromConversationId}:${toConversationId}`]);
                    }
                    res.json({ message: 'Связь-переход обрезана' });
                });
            });
        }

        if (type !== 'sequential' || !fromConversationId || !toConversationId) {
            return res.status(400).json({ message: 'Неизвестная связь' });
        }
        db.all('SELECT * FROM conversations WHERE id IN (?, ?)', [fromConversationId, toConversationId], (err, rows) => {
            if (err) return res.status(500).json({ message: 'Ошибка получения реплик' });
            const from = rows.find(r => String(r.id) === String(fromConversationId));
            const to = rows.find(r => String(r.id) === String(toConversationId));
            if (!from || !to) return res.status(404).json({ message: 'Реплика не найдена' });
            if (from.branch_id !== to.branch_id || to.sort_order < from.sort_order) {
                return res.status(400).json({ message: 'Реплики не связаны напрямую' });
            }
            db.all(`SELECT id FROM conversations WHERE dialogue_id = ? AND branch_id = ? AND sort_order >= ?
                    ORDER BY sort_order, id`, [to.dialogue_id, to.branch_id, to.sort_order], (err, tail) => {
                if (err) return res.status(500).json({ message: 'Ошибка получения реплик' });
                const tailIds = tail.map(t => t.id);
                // to — первая в хвосте; если между from и to есть реплики, связи нет.
                if (tailIds[0] !== to.id) return res.status(400).json({ message: 'Реплики не связаны напрямую' });
                const detachedBranch = `detached_${Date.now()}`;
                db.serialize(() => {
                    db.run('BEGIN TRANSACTION');
                    // Конец ветки уходит в отрезанную часть — вместе с переходом дальше, если он был.
                    db.run(`INSERT INTO conversation_branches (dialogue_id, branch_id, next_branch)
                            SELECT ?, ?, (SELECT next_branch FROM conversation_branches WHERE dialogue_id = ? AND branch_id = ?)`,
                        [to.dialogue_id, detachedBranch, to.dialogue_id, to.branch_id]);
                    db.run('UPDATE conversation_branches SET next_branch = NULL WHERE dialogue_id = ? AND branch_id = ?', [to.dialogue_id, to.branch_id]);
                    db.run('DELETE FROM dialogue_edge_points WHERE dialogue_id = ? AND edge_key = ?', [to.dialogue_id, `seq:${from.id}:${to.id}`]);
                    tailIds.forEach((id, i) => db.run('UPDATE conversations SET branch_id = ?, sort_order = ? WHERE id = ?', [detachedBranch, i, id]));
                    db.run('COMMIT', (err) => {
                        if (err) {
                            db.run('ROLLBACK');
                            return res.status(500).json({ message: 'Ошибка обрезки связи' });
                        }
                        res.json({ message: 'Связь обрезана', newBranch: detachedBranch, moved: tailIds.length });
                    });
                });
            });
        });
    });

    // Отсоединить реплику (перенести в отдельную ветку)
    router.post('/conversations/unlink', (req, res) => {
        const { conversationId } = req.body;
        
        if (!conversationId) {
            return res.status(400).json({ message: 'conversationId обязателен' });
        }
        
        db.serialize(() => {
            db.get('SELECT * FROM conversations WHERE id = ?', [conversationId], (err, conv) => {
                if (err) return res.status(500).json({ message: 'Ошибка получения реплики' });
                if (!conv) return res.status(404).json({ message: 'Реплика не найдена' });
                
                db.get('SELECT id FROM choice_options WHERE conversation_id = ?', [conversationId], (err, choice) => {
                    if (err) return res.status(500).json({ message: 'Ошибка проверки выбора' });
                    if (choice) return res.status(400).json({ message: 'Нельзя отсоединить реплику с выбором' });
                    
                    const detachedBranch = `detached_${Date.now()}`;
                    
                    db.run('INSERT INTO conversation_branches (dialogue_id, branch_id) VALUES (?, ?)',
                        [conv.dialogue_id, detachedBranch],
                        (err) => {
                            if (err) return res.status(500).json({ message: 'Ошибка создания ветки' });
                            
                            db.run('UPDATE conversations SET branch_id = ?, sort_order = 0 WHERE id = ?',
                                [detachedBranch, conversationId],
                                (err) => {
                                    if (err) return res.status(500).json({ message: 'Ошибка отсоединения' });
                                    res.json({ message: 'Реплика отсоединена', newBranch: detachedBranch });
                                }
                            );
                        }
                    );
                });
            });
        });
    });

    // ==================== ВЫБОРЫ ====================
    
    // Создать выбор
    // Отношения варианта ответа: без персонажа ответ ни на чьё отношение не влияет,
    // пороги и эффект тогда сбрасываются, чтобы не остались «висящие» значения.
    function relationFields(body) {
        const charId = parseInt(body.relationGlobalCharId) || null;
        const num = (v, fallback) => Number.isFinite(parseInt(v)) ? Math.max(-100, Math.min(100, parseInt(v))) : fallback;
        if (!charId) return { charId: null, min: -100, max: 100, effect: 0 };
        return { charId, min: num(body.relationRequireMin, -100), max: num(body.relationRequireMax, 100), effect: num(body.relationEffect, 0) };
    }

    // Текст ответа для Кавалера в Доме и для изгнанника; пусто — основной текст.
    function optionEstateTexts(body) {
        const clean = v => (typeof v === 'string' ? v.trim().slice(0, 1000) : '');
        return { cavalier: clean(body.optionTextCavalier), exile: clean(body.optionTextExile) };
    }

    router.post('/choices', (req, res) => {
        const { conversationId, choiceId, optionId, optionText, targetBranch, sortOrder } = req.body;

        if (!conversationId || !choiceId || !optionId || !optionText) {
            return res.status(400).json({ message: 'Не все обязательные поля заполнены' });
        }
        const relation = relationFields(req.body);
        const estateTexts = optionEstateTexts(req.body);

        db.run(`INSERT INTO choice_options (conversation_id, choice_id, option_id, option_text, target_branch, sort_order,
                    relation_global_char_id, relation_require_min, relation_require_max, relation_effect,
                    option_text_cavalier, option_text_exile, option_audiences) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [conversationId, choiceId, optionId, optionText, targetBranch, sortOrder || 0,
             relation.charId, relation.min, relation.max, relation.effect, estateTexts.cavalier, estateTexts.exile,
             normalizeAudiences(req.body.optionAudiences)],
            function(err) {
                if (err) return res.status(500).json({ message: 'Ошибка создания выбора' });
                res.status(201).json({ message: 'Выбор создан', choiceOptionId: this.lastID });
            });
    });

    router.put('/choices/:id', (req, res) => {
        const { id } = req.params;
        const { choiceId, optionId, optionText, targetBranch, sortOrder } = req.body;
        const relation = relationFields(req.body);
        const estateTexts = optionEstateTexts(req.body);

        db.run(`UPDATE choice_options SET choice_id = ?, option_id = ?, option_text = ?, target_branch = ?, sort_order = ?,
                    relation_global_char_id = ?, relation_npc_id = NULL, relation_require_min = ?, relation_require_max = ?, relation_effect = ?,
                    option_text_cavalier = ?, option_text_exile = ?, option_audiences = ? WHERE id = ?`,
            [choiceId, optionId, optionText, targetBranch, sortOrder,
             relation.charId, relation.min, relation.max, relation.effect,
             estateTexts.cavalier, estateTexts.exile, normalizeAudiences(req.body.optionAudiences), id],
            function(err) {
                if (err) return res.status(500).json({ message: 'Ошибка обновления выбора' });
                if (this.changes === 0) return res.status(404).json({ message: 'Выбор не найден' });
                res.json({ message: 'Выбор обновлен' });
            });
    });

    // Удалить выбор
    router.delete('/choices/:id', (req, res) => {
        db.run('DELETE FROM choice_options WHERE id = ?', [req.params.id], function(err) {
            if (err) return res.status(500).json({ message: 'Ошибка удаления выбора' });
            if (this.changes === 0) return res.status(404).json({ message: 'Выбор не найден' });
            res.json({ message: 'Выбор удален' });
        });
    });

    // ==================== ЭКСПОРТ ДИАЛОГА ====================
    
    // Получить диалог в формате для клиента
    router.get('/export/:frequency', (req, res) => {
        const { frequency } = req.params;
        
        db.get('SELECT * FROM dialogues WHERE frequency = ?', [frequency], (err, dialogue) => {
            if (err) return res.status(500).json({ message: 'Ошибка' });
            if (!dialogue) return res.status(404).json({ message: 'Диалог не найден' });
            
            const dialogueId = dialogue.id;
            
            // Получаем персонажей
            db.all(`SELECT c.*, gc.name as gc_name, gc.image as gc_image, gc.portrait_scale as gc_portrait_scale, gc.portrait_x as gc_portrait_x, gc.portrait_y as gc_portrait_y, gc.portrait_mirror as gc_portrait_mirror, gc.portrait_x_rel as gc_portrait_x_rel, gc.portrait_y_rel as gc_portrait_y_rel, gc.default_relation FROM characters c LEFT JOIN global_characters gc ON c.global_character_id = gc.id WHERE c.dialogue_id = ? ORDER BY c.sort_order`, [dialogueId], (err, characters) => {
                if (err) return res.status(500).json({ message: 'Ошибка' });
                
                // Получаем все реплики
                db.all(`SELECT * FROM conversations WHERE dialogue_id = ? ORDER BY branch_id, sort_order`, 
                    [dialogueId], (err, conversations) => {
                    if (err) return res.status(500).json({ message: 'Ошибка' });
                    
                    // Получаем все выборы
                    const convIds = conversations.map(c => c.id);
                    if (convIds.length === 0) {
                        res.json(formatDialogueExport(dialogue, characters, [], []));
                        return;
                    }
                    
                    db.all(`SELECT * FROM choice_options WHERE conversation_id IN (${convIds.map(() => '?').join(',')}) ORDER BY sort_order`,
                        convIds, (err, choices) => {
                        if (err) return res.status(500).json({ message: 'Ошибка' });
                        db.all(`SELECT * FROM conversation_variants WHERE conversation_id IN (${convIds.map(() => '?').join(',')})`,
                            convIds, (err, variants) => {
                            if (err) return res.status(500).json({ message: 'Ошибка' });
                            db.all('SELECT branch_id, next_branch FROM conversation_branches WHERE dialogue_id = ? AND next_branch IS NOT NULL',
                                [dialogueId], (err, branchRows) => {
                                if (err) return res.status(500).json({ message: 'Ошибка' });
                                res.json(formatDialogueExport(dialogue, characters, conversations, choices, variants, jumpsFromBranches(branchRows)));
                            });
                        });
                    });
                });
            });
        });
    });

    // Экспорт диалога в формате терминала (как /api/dialogue/:frequency, без отношений игрока):
    // портреты персонажей, варианты реплик для сословий и тексты ответов для сословий.
    function formatDialogueExport(dialogue, characters, conversations, choices, variants = [], jumps = {}) {
        const result = {
            frequency: dialogue.frequency,
            characters: characters.map(c => ({
                name: c.gc_name || c.name,
                image: c.gc_image || c.image,
                voice: c.voice,
                voiceMode: c.voice_mode || 'none',
                voiceDuration: c.voice_duration,
                window: c.window,
                ...portraitForClient(c.global_character_id ? {
                    portrait_scale: c.gc_portrait_scale, portrait_x: c.gc_portrait_x, portrait_y: c.gc_portrait_y,
                    portrait_mirror: c.gc_portrait_mirror, portrait_x_rel: c.gc_portrait_x_rel, portrait_y_rel: c.gc_portrait_y_rel
                } : c),
                globalCharacterId: c.global_character_id
            })),
            allowedUsers: JSON.parse(dialogue.allowed_users || '[-1]'),
            isActive: dialogue.is_active !== 0,
            maxRepeats: dialogue.max_repeats !== undefined ? dialogue.max_repeats : 1,
            conversations: []
        };
        
        // Группируем реплики по веткам
        const branches = {};
        conversations.forEach(c => {
            if (!branches[c.branch_id]) {
                branches[c.branch_id] = [];
            }
            
            const convChoices = choices.filter(ch => ch.conversation_id === c.id);
            const char = characters.find(ch => ch.id === c.character_id);
            
            const convObj = {
                speaker: char ? (char.gc_name || char.name) : 'Система',
                text: c.text
            };
            
            if (c.custom_image) convObj.image = c.custom_image;
            if (c.fake_name) convObj.fakeName = c.fake_name;
            if (c.voiceline) convObj.voiceline = c.voiceline;
            if (c.typing_speed && c.typing_speed > 0) convObj.typingSpeed = c.typing_speed;
            if (c.voice_offset > 0) convObj.voiceOffset = c.voice_offset;
            if (parseProfile(c.typing_profile)) convObj.typingProfile = parseProfile(c.typing_profile);

            const convVariants = variants.filter(v => v.conversation_id === c.id && v.text);
            if (convVariants.length > 0) {
                convObj.variants = {};
                convVariants.forEach(v => {
                    convObj.variants[v.audience] = {
                        text: v.text,
                        voiceline: v.voiceline || '',
                        fakeName: v.fake_name || '',
                        image: v.custom_image || '',
                        typingSpeed: v.typing_speed > 0 ? v.typing_speed : 0,
                        voiceOffset: v.voice_offset > 0 ? v.voice_offset : 0,
                        typingProfile: parseProfile(v.typing_profile)
                    };
                });
            }

            if (convChoices.length > 0) {
                const choice = convChoices[0];
                convObj.hasChoice = true;
                convObj.choice = {
                    choiceId: choice.choice_id,
                    options: convChoices.map(ch => {
                        const opt = {
                            id: ch.option_id,
                            text: ch.option_text,
                            targetBranch: ch.target_branch
                        };
                        if ((ch.relation_global_char_id !== null && ch.relation_global_char_id !== undefined) || (ch.relation_npc_id !== null && ch.relation_npc_id !== undefined)) {
                            const gcId = ch.relation_global_char_id || ch.relation_npc_id;
                            if (gcId) {
                                opt.relationGlobalCharId = gcId;
                                opt.relationRequireMin = ch.relation_require_min !== null ? ch.relation_require_min : -100;
                                opt.relationRequireMax = ch.relation_require_max !== null ? ch.relation_require_max : 100;
                                opt.relationEffect = ch.relation_effect || 0;
                            }
                        }
                        const optionVariants = {};
                        if (ch.option_text_cavalier) optionVariants.cavalier = ch.option_text_cavalier;
                        if (ch.option_text_exile) optionVariants.exile = ch.option_text_exile;
                        if (Object.keys(optionVariants).length) opt.variants = optionVariants;
                        const audiences = audiencesForClient(ch.option_audiences);
                        if (audiences) opt.audiences = audiences;
                        return opt;
                    })
                };
                if (c.continue_branch) convObj.choice.continueBranch = c.continue_branch;
            }
            
            branches[c.branch_id].push(convObj);
        });
        
        // Главная ветка
        result.conversations = branches['main'] || [];
        
        // Добавляем ветки в нужном формате
        Object.keys(branches).forEach(branchId => {
            if (branchId !== 'main') {
                result[branchId] = {
                    choiceId: branchId,
                    responses: branches[branchId]
                };
            }
        });
        
        return expandContinuations(expandJumps(result, jumps, 'main'));
    }

    // ==================== ГЕНЕРАЦИЯ ID ====================
    
    router.get('/generate-id/:prefix', (req, res) => {
        const { prefix } = req.params;
        const id = `${prefix}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
        res.json({ id });
    });

    return router;
};
