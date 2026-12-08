import React, { useState } from 'react';
import { Button, Input, Modal } from '@heroui/react';
import { Plus } from 'lucide-react';
import { apiFetch, CATEGORIES } from '../utils';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  onAdded: (ip: string) => void;
  onToast: (msg: string) => void;
}

export const AddIpModal: React.FC<Props> = ({ isOpen, onClose, onAdded, onToast }) => {
  const [ip, setIp] = useState('');
  const [alias, setAlias] = useState('');
  const [category, setCategory] = useState('watched');
  const [tags, setTags] = useState('');
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    const cleanIp = ip.trim();
    if (!cleanIp) {
      onToast('请输入有效的 IPv4 或 IPv6 地址');
      return;
    }
    setSaving(true);
    try {
      await apiFetch(`/api/ips/${encodeURIComponent(cleanIp)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          alias: alias.trim(),
          category,
          tags: tags.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
          is_watched: true,
        }),
      });
      onToast(`已建档并开启重点追踪 ${cleanIp}`);
      setIp('');
      setAlias('');
      setTags('');
      onClose();
      onAdded(cleanIp);
    } catch {
      onToast('IP 地址格式无效，请检查后重试');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onOpenChange={(o) => { if (!o) onClose(); }}>
      <Modal.Backdrop className="bg-black/60 backdrop-blur-[2px]">
        <Modal.Container>
          <Modal.Dialog className="sm:max-w-[440px] bg-[var(--v-surface-solid)] border border-[var(--v-border)]">
            <Modal.CloseTrigger />
            <Modal.Header>
              <Modal.Heading className="text-[16px] font-semibold flex items-center gap-2">
                <Plus className="w-4 h-4" />
                手动建档并追踪 IP
              </Modal.Heading>
            </Modal.Header>
            <Modal.Body className="space-y-3.5 py-3">
              <div>
                <label className="block text-[12px] text-[var(--v-text-2)] mb-1">外网 IPv4 / IPv6 地址 *</label>
                <Input
                  aria-label="外网 IP 地址"
                  value={ip}
                  onChange={(e) => setIp(e.target.value)}
                  placeholder="例如：1.1.1.1 或 2408:xxxx::1"
                  className="w-full font-mono"
                />
              </div>
              <div>
                <label className="block text-[12px] text-[var(--v-text-2)] mb-1">备注名（可选）</label>
                <Input
                  aria-label="备注名"
                  value={alias}
                  onChange={(e) => setAlias(e.target.value)}
                  placeholder="例如：公司出口 / 朋友家庭宽带"
                  className="w-full"
                />
              </div>
              <div>
                <label className="block text-[12px] text-[var(--v-text-2)] mb-1">初始分类</label>
                <select
                  className="v-input w-full"
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                >
                  {CATEGORIES.map((c) => (
                    <option key={c.id} value={c.id}>{c.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[12px] text-[var(--v-text-2)] mb-1">标签（逗号分隔，可选）</label>
                <Input
                  aria-label="标签"
                  value={tags}
                  onChange={(e) => setTags(e.target.value)}
                  placeholder="例如：远程办公, 重点监控"
                  className="w-full"
                />
              </div>
            </Modal.Body>
            <Modal.Footer className="gap-2">
              <Button variant="secondary" size="sm" onPress={onClose}>取消</Button>
              <Button size="sm" isDisabled={saving} onPress={submit}>
                {saving ? '添加中...' : '确认追踪'}
              </Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
};
